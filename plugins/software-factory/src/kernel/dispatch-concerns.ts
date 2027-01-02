/**
 * The debounced and fast-path triggers of the one PM concern route: the
 * wave-end stall turn in concerns mode (`runStallPm` with no parked slugs),
 * run mid-iteration between dispatch decisions. The debounce reuses
 * `limits.steerDebounceSeconds`; a blocking concern skips it. Single flight:
 * concern and steer turns share the one tracked boundary PM turn, so two
 * PM turns never overlap; dispatch admits ready work while the turn runs and
 * waits for it before wave end.
 * While eligible work can fill available capacity, ordinary concerns only
 * aggregate in the debounce window; the debounced turn runs when no
 * candidate admission would start remains — held, gated, drained,
 * over-budget, type-blocked or pending-on-running work does not fill
 * capacity, wave exhaustion included. The fast path is unchanged: it fires
 * at once regardless of capacity.
 * Each turn takes one batch of the undisposed items (blocking first, then
 * oldest, with the remainder counted in the brief); later turns take the rest.
 * The debounce only times when a turn runs.
 */
import { deriveConcerns } from "./concern-dispositions.js";
import { devLaneAllows } from "./dev-gating.js";
import {
  drainAllows,
  holdAllows,
  reviewFenceAllows,
  turnAllows,
} from "./dispatch-admit.js";
import { blockingStallSeq } from "./dispatch-holds.js";
import {
  awaitHeldWindow,
  pollErrorResult,
  reloadHolds,
} from "./dispatch-poll.js";
import {
  finishPmTurn,
  liveSteerBinding,
  startPmTurnWithBaseline,
} from "./dispatch-pm-turn.js";
import { dispatchable } from "./dispatch-start.js";
import { settledTurns } from "./dispatch-state.js";
import type {
  ActiveHolds,
  ConcernPoll,
  DispatchResult,
  DispatchState,
  PmTurnHandle,
  PollStage,
  SteerWatch,
} from "./dispatch-types.js";
import { STEER_DEBOUNCE_MS } from "./dispatch-watch.js";
import { stepTarget } from "./flow-context.js";
import { taskTypeBlocked } from "./infra-handling.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { next } from "./next.js";
import {
  blockingRaisers,
  concernsToJudge,
  debtsToJudge,
  isFastPathConcern,
  standingMarks,
} from "./pm/holds.js";
import { runStallPm } from "./pm.js";
import type {
  Action,
  State,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/**
 * Whether a dev-pipeline candidate fills capacity. Admission dispatches it
 * ahead of the running-set, dispatchable and development-lane checks, so
 * only a type-blocked task or a pipeline run that already failed this
 * iteration (refused on every later pass) keeps it from filling.
 */
function pipelineFillsCapacity(
  state: DispatchState,
  slug: string,
  bySlug: ReadonlyMap<string, TaskFile>,
): boolean {
  if (state.cicdPipelineFailed !== undefined) return false;
  const task = bySlug.get(slug);
  return task === undefined || !taskTypeBlocked(state.runtime, task);
}

/**
 * Whether one agent-step candidate passes admission's refusals: the drain
 * and hold on unstarted work, the iteration turn budget, and an
 * unavailable step target.
 */
function stepFillsCapacity(
  state: DispatchState,
  task: TaskFile,
  taskState: TaskState,
  step: string,
  records: readonly StepRecord[],
  turnsUsed: number,
  hold?: ActiveHolds,
): boolean {
  if (!drainAllows(state, task)) return false;
  if (!reviewFenceAllows(state, task, taskState)) return false;
  if (hold !== undefined && !holdAllows(state, task.slug, hold)) return false;
  if (!turnAllows(state, turnsUsed)) return false;
  return (
    stepTarget(state.runtime, task, taskState, step, records).unavailable ===
    undefined
  );
}

/** Whether one checks/merge candidate passes admission's drain and hold. */
function scriptFillsCapacity(
  state: DispatchState,
  task: TaskFile,
  taskState: TaskState,
  hold?: ActiveHolds,
): boolean {
  if (taskState.turns === 0 && !drainAllows(state, task)) return false;
  if (!reviewFenceAllows(state, task, taskState)) return false;
  return !(
    hold !== undefined &&
    (hold.slugs.has(task.slug) || hold.followUps?.has(task.slug)) &&
    !state.started.has(task.slug) &&
    taskState.turns === 0
  );
}

/**
 * Whether dispatch can fill available capacity: some candidate `next`
 * proposes is one admission would actually start this pass. The checks
 * mirror admission's refusals — a frozen infra fault, a stopped task type,
 * the development-lane gates, a drain or hold on unstarted work, the
 * iteration turn budget, and an unavailable step target — so held, gated or
 * over-budget ready work, and pending work still waiting on a predecessor,
 * never count as filling capacity. Work waiting on the agent gate or a
 * semaphore is refused this pass but stays queued eligible work that
 * starts as slots free, so it still fills capacity; once it is running
 * or settled the next pass re-reads the pool. The one permanent refusal
 * is a dev-pipeline that already failed this iteration: admission
 * refuses it on every pass, so it cannot fill capacity.
 */
/** Whether one proposed action passes admission's refusals. */
function actionFillsCapacity(
  state: DispatchState,
  snapshot: State,
  bySlug: ReadonlyMap<string, TaskFile>,
  running: ReadonlySet<string>,
  records: readonly StepRecord[],
  turnsUsed: number,
  hold: ActiveHolds | undefined,
  action: Action,
): boolean {
  if (action.kind === "boundary" || action.kind === "exit") return false;
  if (action.kind === "dev-pipeline") {
    return pipelineFillsCapacity(state, action.slug, bySlug);
  }
  const slug = action.slug;
  if (running.has(slug) || !dispatchable(state, slug)) return false;
  const task = bySlug.get(slug);
  if (task === undefined || taskTypeBlocked(state.runtime, task)) return false;
  if (
    !devLaneAllows(
      task,
      action,
      snapshot,
      state.runtime.configs.process.flows,
      hold?.gates,
    )
  )
    return false;
  const taskState = snapshot.tasks[slug];
  if (taskState === undefined) return false;
  if (action.kind === "step") {
    return stepFillsCapacity(
      state,
      task,
      taskState,
      action.step,
      records,
      turnsUsed,
      hold,
    );
  }
  if (action.kind === "checks" || action.kind === "merge") {
    return scriptFillsCapacity(state, task, taskState, hold);
  }
  // `finish`/`park` settle inline once the dev-lane rule admits them.
  return true;
}

/** Whether anything could start in a free slot now: nothing held, gated or waiting for approval counts. */
export function canFillCapacity(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  hold?: ActiveHolds,
): boolean {
  const running = new Set(state.running.keys());
  const turnsUsed = settledTurns(records, state.iteration);
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  return next(snapshot, state.runtime.limits, running).some((action) =>
    actionFillsCapacity(
      state,
      snapshot,
      bySlug,
      running,
      records,
      turnsUsed,
      hold,
      action,
    ),
  );
}

function triggerStanding(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  hold?: ActiveHolds,
): { ids: Set<string>; fast: boolean; canFill: boolean } | undefined {
  const judged = standingMarks(
    records,
    state.holds,
    tasks,
    state.runtime.configs.process.flows,
  );
  const unmarked = concernsToJudge(
    records,
    judged,
    tasks,
    state.runtime.configs.process.flows,
    state.holds,
  );
  const debts = debtsToJudge(records, judged, tasks, state.holds);
  const ids = new Set([
    ...unmarked.map((concern) => concern.id),
    ...debts.map((debt) => debt.id ?? `debt@${debt.seq}`),
  ]);
  if (ids.size === 0) return undefined;
  const derived = deriveConcerns(records, {
    tasks,
    holds: state.holds,
    flows: state.runtime.configs.process.flows,
  }).concerns;
  const failure = blockingStallSeq(
    records,
    state.iteration,
    state.launchSeqAfter,
  );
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
  return {
    ids,
    fast,
    canFill: canFillCapacity(state, snapshot, tasks, records, hold),
  };
}

/** Whether a signal, drain or stop file bars a background boundary poll this pass. */
export function concernPollBlocked(state: DispatchState): boolean {
  return (
    state.cancelled ||
    state.drain !== undefined ||
    state.opts.signals?.shouldStop() === true ||
    hasStopFile(state.runtime)
  );
}

/** The one PM concern turn, single-flighted and holds-reloaded after. */
async function startConcernTurn(
  state: DispatchState,
  snapshot: State,
): Promise<PmTurnHandle> {
  state.concernWindow = undefined;
  return startPmTurnWithBaseline(state, "concern", async () => {
    await runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: "pm" },
      () =>
        runStallPm(state.runtime, {
          iteration: state.iteration,
          state: snapshot,
          slugs: [],
          cwd: state.runtime.paths.goalCheckout,
          running: { has: (slug) => state.running.has(slug) },
          ...liveSteerBinding(state),
        }),
    );
    return reloadHolds(state, "holds after the concern turn");
  });
}

/** Whether a tracked PM turn, follow-up check, or stop signal makes this pass idle; a stop clears the window. */
function concernTurnIdle(state: DispatchState): boolean {
  if (state.pmTurn !== undefined || state.executionReview !== undefined)
    return true;
  if (concernPollBlocked(state)) {
    state.concernWindow = undefined;
    return true;
  }
  return false;
}

/** Milliseconds left on the current concern set's debounce window, restarting on a changed set. */
function concernDebounceRemaining(
  state: DispatchState,
  ids: ReadonlySet<string>,
): number {
  const now = state.now();
  const window = state.concernWindow;
  const since =
    window !== undefined && sameIds(window.ids, ids) ? window.since : now;
  if (since === now) state.concernWindow = { ids, since };
  const debounceMs = state.runtime.limits.steerDebounceMs ?? STEER_DEBOUNCE_MS;
  return debounceMs - (now - since);
}

/** The wait this pass owes before a concern turn may run; undefined means the turn is due. */
function concernWait(
  fast: boolean,
  canFill: boolean,
  remaining: number,
  steerHeldMs: number | undefined,
): ConcernPoll | undefined {
  if (!fast && canFill) {
    if (steerHeldMs !== undefined) return { ran: false, heldMs: steerHeldMs };
    // Still aggregating: keep the pass alive until the window closes so a
    // pool that empties mid-window is judged promptly; once the window has
    // closed, admission alone drives the loop (no zero-ms wake spin).
    return remaining > 0 ? { ran: false, heldMs: remaining } : { ran: false };
  }
  if (!fast && steerHeldMs !== undefined) {
    return { ran: false, heldMs: steerHeldMs };
  }
  if (!fast && remaining > 0) return { ran: false, heldMs: remaining };
  return undefined;
}

/**
 * Polls the undisposed concerns between dispatch decisions, beside the steer
 * poll. A set that changed restarts its debounce window; the fast path runs
 * at once. While eligible work can fill available capacity the window only
 * aggregates: admission claims the capacity first, and the turn runs on a
 * later pass once no startable candidate remains (wave exhaustion included),
 * the window having kept the set's age. A recorded failed attempt owns its
 * raise batch: no new turn until a concern is raised again after it, so a
 * failed batch never busy-loops; a failure recorded before this launch does
 * not own the batch on resume. A steer batch inside its debounce defers
 * the debounced concern turn either way: the steer turn claims first and may
 * judge the concerns it names. The fast path ignores both gates.
 */
export async function pollConcernTurn(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  steerHeldMs?: number,
  hold?: ActiveHolds,
  background = false,
): Promise<ConcernPoll> {
  const idle: ConcernPoll = { ran: false };
  if (concernTurnIdle(state)) return idle;
  if (!(await state.runtime.store.plans.exists())) return idle;
  if (state.pmTurn !== undefined) return idle;
  if (state.executionReview !== undefined) return idle;
  const standing = triggerStanding(state, snapshot, tasks, records, hold);
  if (standing === undefined) {
    state.concernWindow = undefined;
    return idle;
  }
  const { ids, fast, canFill } = standing;
  const remaining = concernDebounceRemaining(state, ids);
  const wait = concernWait(fast, canFill, remaining, steerHeldMs);
  if (wait !== undefined) return wait;
  const turn = await startConcernTurn(state, snapshot);
  if (background) return { ran: true, pending: true };
  const error = await finishPmTurn(state, turn);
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
    stage.polled.hold,
    true,
  );
  if (concern.error) return pollErrorResult(state, concern.error);
  // A due concern turn runs beside admission: ready work keeps dispatching
  // within capacity while the PM decides, and the loop waits for it before
  // wave end. Only an awaited turn closes the pass before admission.
  if (concern.ran && !concern.pending) return "continue";
  const postAdmit = await admit(concern.heldMs);
  if (postAdmit !== undefined) return postAdmit;
  // A tracked PM turn owns the boundary until it settles: wave end waits
  // for it and re-reads the holds and tasks it wrote rather than sleeping
  // out a steer/concern debounce window here.
  if (state.pmTurn !== undefined) return undefined;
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
