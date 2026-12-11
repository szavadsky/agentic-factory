/**
 * The debounced and fast-path triggers of the one PM concern route: the
 * wave-end stall turn in concerns mode (`runStallPm` with no parked slugs),
 * run mid-iteration between dispatch decisions. The debounce reuses
 * `limits.steerDebounceSeconds`; a blocking concern skips it. Single flight:
 * this trigger and the wave-end stall stage share `concernTurnInFlight`, and
 * the dispatch loop awaits each turn, so two PM concern turns never overlap.
 * The debounced turn runs only when work waits on the decision (a pending or
 * ready task that is not running) or the fast path fires; with nothing
 * waiting, wave-end or boundary owns the judgement and no PM turn is spent.
 * Each turn takes every undisposed concern the route judges — no age rule, no
 * window over the set itself; the debounce only times when the turn runs.
 */
import { type DerivedConcern, deriveConcerns } from "./concern-dispositions.js";
import { failedStallSeq } from "./dispatch-holds.js";
import {
  awaitHeldWindow,
  pollErrorResult,
  reloadHolds,
} from "./dispatch-poll.js";
import type {
  ConcernPoll,
  DispatchResult,
  DispatchState,
  PollStage,
  SteerWatch,
} from "./dispatch-types.js";
import { STEER_DEBOUNCE_MS } from "./dispatch-watch.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { concernsToJudge, debtsToJudge } from "./pm/holds.js";
import { runStallPm } from "./pm.js";
import type { State, StepRecord, TaskFile } from "./types.js";

/**
 * The blocking fast path, decided from existing outcome fields only: an
 * upscope-kind concern always; otherwise a non-FYI concern whose raising task
 * still has a pending or ready dependent. `blocking` is that raiser set.
 */
export function isFastPathConcern(
  concern: Pick<DerivedConcern, "kind" | "calibration" | "raisers">,
  blocking: ReadonlySet<string>,
): boolean {
  if (concern.kind === "upscope") return true;
  if (concern.calibration === "fyi") return false;
  return concern.raisers.some(
    (raiser) => raiser.slug !== undefined && blocking.has(raiser.slug),
  );
}

/** Raiser slugs that still have a pending or ready dependent in the snapshot. */
function blockingRaisers(snapshot: State): Set<string> {
  const out = new Set<string>();
  for (const task of Object.values(snapshot.tasks)) {
    if (task.status !== "pending" && task.status !== "ready") continue;
    for (const dep of task.deps ?? []) out.add(dep);
  }
  return out;
}

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

function triggerStanding(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): { ids: Set<string>; fast: boolean; waiting: boolean } | undefined {
  const judged = new Set(state.holds.map((hold) => hold.steer));
  const unmarked = concernsToJudge(records, judged, tasks);
  const debts = debtsToJudge(records, judged, tasks);
  const ids = new Set([
    ...unmarked.map((concern) => concern.id),
    ...debts.map((debt) => debt.id ?? `debt@${debt.seq}`),
  ]);
  if (ids.size === 0) return undefined;
  const derived = deriveConcerns(records, {
    tasks,
    holds: state.holds,
  }).concerns;
  const failure = failedStallSeq(records, state.iteration);
  if (failure > 0) {
    const raisedAfter = [...ids].some(
      (id) => (derived.get(id)?.lastSeq ?? 0) > failure,
    );
    if (!raisedAfter) return undefined;
  }
  const blocking = blockingRaisers(snapshot);
  const fast = unmarked.some((concern) => {
    const found = derived.get(concern.id);
    return found !== undefined && isFastPathConcern(found, blocking);
  });
  // A task between its flow steps is in flight, not waiting on a decision;
  // its next turn is already its flow's to admit.
  const waiting = Object.entries(snapshot.tasks).some(
    ([slug, task]) =>
      (task.status === "pending" || task.status === "ready") &&
      !state.running.has(slug) &&
      !state.started.has(slug),
  );
  return { ids, fast, waiting };
}

/**
 * Polls the undisposed concerns between dispatch decisions, beside the steer
 * poll. A set that changed restarts its debounce window; the fast path runs
 * at once. A recorded failed attempt owns its raise batch: no new turn until
 * a concern is raised again after it. A steer batch inside its debounce
 * defers the debounced concern turn: the steer turn claims first and may
 * judge the concerns it names. The fast path ignores it.
 */
export async function pollConcernTurn(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  steerHeldMs?: number,
): Promise<ConcernPoll> {
  const idle: ConcernPoll = { ran: false };
  if (state.concernTurnInFlight) return idle;
  if (
    state.cancelled ||
    state.drain !== undefined ||
    state.opts.signals?.shouldStop() ||
    hasStopFile(state.runtime)
  ) {
    state.concernWindow = undefined;
    return idle;
  }
  if (!(await state.runtime.store.plans.exists())) return idle;
  const standing = triggerStanding(state, snapshot, tasks, records);
  if (standing === undefined) {
    state.concernWindow = undefined;
    return idle;
  }
  const { ids, fast, waiting } = standing;
  if (!fast && !waiting) return idle;
  const now = state.now();
  const window = state.concernWindow;
  const since =
    window !== undefined && sameIds(window.ids, ids) ? window.since : now;
  if (since === now) state.concernWindow = { ids, since };
  const debounceMs = state.runtime.limits.steerDebounceMs ?? STEER_DEBOUNCE_MS;
  if (!fast && steerHeldMs !== undefined) {
    return { ran: false, heldMs: steerHeldMs };
  }
  if (!fast && now - since < debounceMs) {
    return { ran: false, heldMs: debounceMs - (now - since) };
  }
  if (state.concernTurnInFlight) return idle;
  state.concernTurnInFlight = true;
  state.concernWindow = undefined;
  try {
    await runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: "pm" },
      () =>
        runStallPm(state.runtime, {
          iteration: state.iteration,
          state: snapshot,
          slugs: [],
          cwd: state.runtime.paths.goalCheckout,
          running: new Set(state.running.keys()),
        }),
    );
  } finally {
    state.concernTurnInFlight = false;
  }
  const error = await reloadHolds(state, "holds after the concern turn");
  return { ran: true, ...(error ? { error } : {}) };
}

/**
 * One pass segment: the concern poll, then admission (which races the
 * concern debounce wake), then the held-window wait. The admit callback is
 * the dispatch loop's admission pass bound to this pass's read.
 */
export async function runConcernAndAdmitPass(
  state: DispatchState,
  stage: PollStage,
  watch: SteerWatch,
  heldSince: { value: number | undefined },
  debounceMs: number,
  admit: (wakeMs?: number) => Promise<DispatchResult | "continue" | undefined>,
): Promise<DispatchResult | "continue" | undefined> {
  const concern: ConcernPoll = await pollConcernTurn(
    state,
    stage.snapshot,
    stage.tasks,
    stage.records,
    stage.polled.heldMs,
  );
  if (concern.error) return pollErrorResult(state, concern.error);
  if (concern.ran) return "continue";
  const postAdmit = await admit(concern.heldMs);
  if (postAdmit !== undefined) return postAdmit;
  // Pending steers inside their debounce window keep the pass alive: the
  // batch gets its one claim and PM turn before the wave ends. A live
  // writer keeps restarting its window; the two-window cap ends the wait
  // instead of stalling the wave forever.
  const heldMs =
    stage.polled.heldMs === undefined
      ? concern.heldMs
      : concern.heldMs === undefined
        ? stage.polled.heldMs
        : Math.min(stage.polled.heldMs, concern.heldMs);
  if (await awaitHeldWindow(state, heldMs, heldSince, debounceMs, watch)) {
    return "continue";
  }
  return undefined;
}
