/**
 * The dispatch facade: one iteration's loop (`next` proposes, admission
 * disposes) and the public result/options. The rule modules are
 * `dispatch-{state,holds,start,poll,admit,boundary,end}.ts`.
 */

import { logger } from "../core/logger.js";
import { checkBase } from "./baseline.js";
import {
  hasInfraBaseline,
  maybeStartBaselineRechecks,
  waitForInFlightBaseChecks,
} from "./baseline-recheck.js";
import { answerSettledSpikeSteers } from "./boundary-spike.js";
import { writeDueCicdEscalations } from "./cicd-escalation.js";
import { settleCicdSkips } from "./cicd-repair.js";
import type { derive } from "./derive.js";
import { deriveForRuntime } from "./runtime-derive.js";
import {
  LEASE_POLL_MS,
  admitAction,
  clearLeaseRefused,
  leaseRefused,
  updateDrain,
  waitForLeaseCapacity,
} from "./dispatch-admit.js";
import { runConcernAndAdmitPass } from "./dispatch-concerns.js";
import {
  attachFollowUpHolds,
  awaitExecutionReview,
  pollExecutionReview,
  takeSettledExecutionReview,
  updateReviewFence,
} from "./dispatch-execution-review.js";
import { applyPendingExecutionReview } from "./execution-review-apply.js";
import { drainForPromote } from "./dispatch-boundary.js";
import {
  clearSupersededStepFaults,
  releaseDueRetries,
  waitForNextRetry,
} from "./dispatch-infra-wait.js";
import { waveEnd } from "./dispatch-end.js";
import {
  answerStoredTaskSteers,
  pollErrorResult,
  pollSteers,
  waitForBatch,
} from "./dispatch-poll.js";

import {
  awaitPmTurn,
  fenceBlocks,
  flightFence,
  pmTurnInFlight,
  takeSettledPmTurn,
} from "./dispatch-pm-turn.js";
import { prepareDispatch, settledTurns } from "./dispatch-state.js";
import type {
  DispatchOptions,
  DispatchResult,
  DispatchState,
  PollStage,
  SteerWatch,
} from "./dispatch-types.js";
import { createSteerWatch, STEER_DEBOUNCE_MS } from "./dispatch-watch.js";
import { settleGateAdjudications } from "./gate-adjudication-settle.js";
import { taskTypeBlocked } from "./infra-handling.js";
import { scanInbox } from "./mailbox.js";
import { next } from "./next.js";
import { reconcileInFlightRecords } from "./recovery.js";
import type { Action, KernelRuntime, TaskFile } from "./types.js";

export { INFRA_REDISPATCH_DELAYS_MS } from "./dispatch-start.js";
export type {
  DispatchOptions,
  DispatchResult,
  DrainedEpic,
} from "./dispatch-types.js";
export { waitForBatch };

async function settleRunning(state: DispatchState): Promise<void> {
  await Promise.allSettled([...state.running.values()].map((r) => r.promise));
}

async function admitPassPrelude(
  state: DispatchState,
  stage: PollStage,
): Promise<void> {
  drainForPromote(state, stage.snapshot);
  await settleCicdSkips(state.runtime, stage.snapshot);
  // Skip while a PM turn is in flight: gate adjudication's repair-task
  // writes are another writer during a tentative flight; the next pass
  // after settlement settles them.
  if (!pmTurnInFlight(state)) {
    await settleGateAdjudications(state.runtime, stage.snapshot);
  }
  await writeDueCicdEscalations(state.runtime, stage.snapshot);
}

function runningMatchesRead(state: DispatchState, read: LoopRead): boolean {
  const runningNow = new Set(state.running.keys());
  return (
    runningNow.size === read.runningAtRead.size &&
    ![...runningNow].some((slug) => !read.runningAtRead.has(slug))
  );
}

async function waitWhileRunning(
  state: DispatchState,
  watch: SteerWatch,
  wakeMs?: number,
): Promise<void> {
  // The watch's wake breaks the wait when a steer has sat long enough:
  // the next pass claims it and runs its PM turn before these end.
  // A pending step-crash backoff wakes the loop the same way so a crashed
  // slug re-enters dispatch promptly while other work runs; outage and setup
  // faults stay at wave end.
  const retryAbort = new AbortController();
  const retryWait = waitForNextRetry(state, retryAbort.signal);
  const leasePoll = leaseRefused(state)
    ? state.sleep(LEASE_POLL_MS, { signal: retryAbort.signal })
    : undefined;
  try {
    await Promise.race([
      ...state.running.values().map((r) => r.promise),
      watch.wake(),
      // A tracked boundary PM turn or follow-up check settling re-reads the
      // state it changed even when an earlier slot notify landed on an
      // abandoned wait.
      ...(state.pmTurn !== undefined ? [state.pmTurn.done] : []),
      ...(state.executionReview !== undefined
        ? [state.executionReview.done]
        : []),
      ...(state.slotWake !== undefined ? [state.slotWake.wait()] : []),
      ...(retryWait !== undefined ? [retryWait] : []),
      // The concern debounce wake breaks the wait the same way, so a due
      // concern turn never waits for a running task to settle first.
      ...(wakeMs !== undefined
        ? [waitForBatch(wakeMs, watch, state.sleep)]
        : []),
      ...(leasePoll !== undefined ? [leasePoll] : []),
    ]);
  } finally {
    retryAbort.abort();
  }
}

async function runAdmitPass(
  state: DispatchState,
  stage: PollStage,
  read: LoopRead,
  watch: SteerWatch,
  wakeMs?: number,
): Promise<DispatchResult | "continue" | undefined> {
  await admitPassPrelude(state, stage);
  // A running task that finished during the awaits above is absent from the
  // read's snapshot (or vice versa): re-read rather than admit from a stale
  // snapshot that disagrees with the live running set.
  if (!runningMatchesRead(state, read)) {
    return "continue";
  }
  if (state.running.size > 0 && state.opts.sleep === undefined) {
    releaseDueRetries(state);
  }
  clearLeaseRefused(state);
  const settledInline = await admitWave(state, stage, read);
  if (settledInline === "continue") return "continue";
  if (state.running.size > 0) {
    await waitWhileRunning(state, watch, wakeMs);
    return "continue";
  }
  const leaseWait = await waitForLeaseCapacity(state);
  if (leaseWait !== undefined) return leaseWait;
  // A terminal action settled inline: the read predates it, and a dependent
  // it unblocked is ready only in a fresh one.
  return settledInline ? "continue" : undefined;
}

/**
 * The dispatch loop: `next` proposes, this loop admits. Admission reserves the
 * turn's named semaphores across tiers; within a wave, order comes from `deps`
 * only. A task whose tiers all ended on transient infra is
 * re-dispatched after a backoff inside the same iteration, so a transport
 * glitch never freezes it for the launch. On an optional iteration limit —
 * turns, wall clock or dollars — the loop drains: a task that has not started
 * this iteration gets no turn, tasks already started finish their flow,
 * in-flight work settles, then the caller ends the iteration normally. Only
 * when nothing is dispatchable does the wave run the steward, the stall PM and
 * the plan check, and only then does an infra fault end it.
 */
interface LoopRead {
  runningAtRead: Set<string>;
  tasks: Awaited<ReturnType<KernelRuntime["store"]["listTasks"]>>;
  recordsBefore: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>;
  snapshot: ReturnType<typeof derive>;
}

/** Snapshot the running set before reading records, never after. */
async function readLoop(state: DispatchState): Promise<LoopRead> {
  const runningAtRead = new Set(state.running.keys());
  const tasks = await state.runtime.store.listTasks();
  const { records: recordsBefore } = await reconcileInFlightRecords(
    state.runtime,
    runningAtRead,
    await state.runtime.store.listRecords(),
  );
  return {
    runningAtRead,
    tasks,
    recordsBefore,
    snapshot: deriveForRuntime(state.runtime, tasks, recordsBefore),
  };
}

/** Starts a baseline recheck scan when the records carry an infra baseline; a failure only warns. */
function startBaselineRecheck(
  state: DispatchState,
  runtime: KernelRuntime,
  records: LoopRead["recordsBefore"],
): Promise<void> | undefined {
  if (!hasInfraBaseline(records, runtime.repoPaths)) return undefined;
  return maybeStartBaselineRechecks({
    configs: runtime.configs,
    store: runtime.store,
    repoPaths: runtime.repoPaths,
    records,
    now: state.now,
    runCheck: (configs, store, repoRoot, branch, commit, repo, goalCheckout) =>
      checkBase(
        configs,
        store,
        repoRoot,
        branch,
        commit,
        repo,
        goalCheckout,
        undefined,
        runtime.signals?.signal,
      ),
  }).catch((error) => {
    logger.warn(
      `[factory] baseline recheck scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

/** Tracks the one in-flight baseline recheck scan for the dispatch loop. */
interface RecheckTracker {
  pending?: Promise<void>;
}

/** Kicks a baseline recheck scan unless one is already in flight. */
function kickBaselineRecheck(
  state: DispatchState,
  runtime: KernelRuntime,
  tracker: RecheckTracker,
  records: LoopRead["recordsBefore"],
): void {
  if (tracker.pending !== undefined) return;
  const started = startBaselineRecheck(state, runtime, records);
  if (started === undefined) return;
  tracker.pending = started.finally(() => {
    tracker.pending = undefined;
  });
}

/** Answer the routed steers whose answer exists after the last pass. */
async function answerSettledSteersAtStop(state: DispatchState): Promise<void> {
  const read = await readLoop(state);
  const scanned = await scanInbox(state.runtime.store, { settleMs: 0 });
  const answered = await answerStoredTaskSteers(
    state.runtime.store,
    read.recordsBefore,
    scanned,
  );
  await answerSettledSpikeSteers(
    state.runtime,
    read.tasks,
    read.snapshot,
    read.recordsBefore,
    scanned.filter((steer) => !answered.has(steer.id)),
  );
}

/** Poll the inbox and the iteration brake; a failed poll ends the iteration. */
async function pollStage(
  state: DispatchState,
  read: LoopRead,
  watch: SteerWatch,
): Promise<PollStage | DispatchResult> {
  const polled = await pollSteers(
    state,
    read.snapshot,
    read.tasks,
    read.recordsBefore,
    watch,
  );
  if (polled.error) return pollErrorResult(state, polled.error);
  attachFollowUpHolds(
    polled.hold,
    read.tasks,
    read.recordsBefore,
    read.snapshot,
    state.executionReview?.slugs,
  );
  // A background steer turn records on settlement; the loop wakes and
  // re-reads it on the next pass, so this pass prices the read it already did.
  const turnsUsed = settledTurns(read.recordsBefore, state.iteration);
  await updateDrain(state, polled, read.recordsBefore, turnsUsed);
  updateReviewFence(
    state,
    read.snapshot,
    read.tasks,
    read.recordsBefore,
    polled.hold,
  );
  return {
    polled,
    records: read.recordsBefore,
    turnsUsed,
    tasks: read.tasks,
    snapshot: read.snapshot,
  };
}

/** The dispatch loop's steer watch, ticking only when the caller asked for a tick. */
function createDispatchWatch(
  runtime: KernelRuntime,
  state: DispatchState,
  opts: DispatchOptions,
  debounceMs: number,
): SteerWatch {
  return createSteerWatch(runtime.store, state.seenSteers, {
    ...(opts.steerWatchTickMs !== undefined
      ? { tickMs: opts.steerWatchTickMs }
      : {}),
    now: state.now,
    debounceMs,
    deliver: (steer) => state.liveSteers.inject(steer),
    ...(opts.onSteerWatchTick ? { onTick: opts.onSteerWatchTick } : {}),
  });
}

/** One poll-to-wave-end segment: the concern/steer pass, then wave end; "continue" loops again. */
async function concernAndWaveEnd(
  state: DispatchState,
  read: LoopRead,
  stage: PollStage,
  watch: SteerWatch,
  heldSince: { value: number | undefined },
  debounceMs: number,
): Promise<DispatchResult | "continue"> {
  pollExecutionReview(
    state,
    stage.snapshot,
    stage.tasks,
    stage.records,
    stage.polled.hold,
  );
  // The debounced/fast-path concern turn is the wave-end stall route in
  // concerns mode, tracked beside admission; wave end waits for any
  // tracked PM turn before finishing.
  const concernAdmit = await runConcernAndAdmitPass(
    state,
    stage,
    watch,
    heldSince,
    debounceMs,
    (wakeMs) => runAdmitPass(state, stage, read, watch, wakeMs),
  );
  if (concernAdmit === "continue") return "continue";
  if (concernAdmit !== undefined) return concernAdmit;
  const ended = await waveEnd(
    state,
    read.snapshot,
    stage.turnsUsed,
    read.runningAtRead,
  );
  if (ended === "continue") return "continue";
  // A terminal script step settles inside this wave, after the poll read;
  // answer its steer here because the wave may end without another pass.
  await answerSettledSteersAtStop(state);
  return ended;
}

/** Settles a terminal goal: waits out a tracked PM turn, then drains and stops. */
async function terminalStop(
  state: DispatchState,
  read: LoopRead,
): Promise<DispatchResult | "continue"> {
  const pm = await awaitPmTurn(state);
  if (pm.error !== undefined) return pollErrorResult(state, pm.error);
  if (pm.waited) return "continue";
  const review = await awaitExecutionReview(state);
  if (review.error !== undefined) return pollErrorResult(state, review.error);
  if (review.waited) return "continue";
  await settleRunning(state);
  // A final settle must answer its spike steer before the launch stops:
  // a terminal goal never reaches the boundary that would answer it.
  await answerSettledSteersAtStop(state);
  return {
    reason: "terminal",
    turns: settledTurns(read.recordsBefore, state.iteration),
    taskTurnsStarted: state.taskTurnsStarted,
    allReadyHeld: false,
  };
}

/** Whether `stop-task-types` took the action's task type out of dispatch. */
function typeBlocked(
  state: DispatchState,
  tasks: readonly TaskFile[],
  slug: string,
): boolean {
  const task = tasks.find((candidate) => candidate.slug === slug);
  return task !== undefined && taskTypeBlocked(state.runtime, task);
}

/** Every proposed action is offered to admission once, in `next` order. */
async function admitWave(
  state: DispatchState,
  stage: PollStage,
  read: LoopRead,
): Promise<boolean | "continue"> {
  const withheld = new Set(read.runningAtRead);
  const candidates = next(
    stage.snapshot,
    state.runtime.limits,
    withheld,
  ).filter(
    (action): action is Action & { slug: string } =>
      action.kind !== "boundary" &&
      action.kind !== "exit" &&
      !typeBlocked(state, stage.tasks, action.slug),
  );
  const fence = await flightFence(
    state,
    candidates.map((action) => action.slug),
  );
  let settledInline = false;
  for (const action of candidates) {
    // A PM turn that settled after this pass's read rewrote holds/tasks;
    // admit no more from the stale snapshot, the loop top accounts the
    // flight once and re-reads.
    if (state.pmTurn?.settled) return "continue";
    if (fenceBlocks(fence, state, action.slug, stage.tasks)) continue;
    const ranTerminal = await admitAction(
      state,
      action,
      stage.tasks,
      stage.snapshot,
      stage.polled.hold,
      stage.turnsUsed,
      stage.records,
      read.runningAtRead,
    );
    settledInline ||= ranTerminal;
  }
  return settledInline;
}

export async function runDispatch(
  runtime: KernelRuntime,
  opts: DispatchOptions,
): Promise<DispatchResult> {
  await applyPendingExecutionReview(runtime);
  const prepared = await prepareDispatch(runtime, opts);
  if ("reason" in prepared) return prepared;
  const state = prepared;
  const debounceMs = runtime.limits.steerDebounceMs ?? STEER_DEBOUNCE_MS;
  const heldSince: { value: number | undefined } = { value: undefined };
  const watch = createDispatchWatch(runtime, state, opts, debounceMs);
  const recheck: RecheckTracker = {};
  try {
    for (;;) {
      const settledPm = takeSettledPmTurn(state);
      if (settledPm?.error !== undefined) {
        return pollErrorResult(state, settledPm.error);
      }
      const settledReview = takeSettledExecutionReview(state);
      if (settledReview?.error !== undefined) {
        return pollErrorResult(state, settledReview.error);
      }
      const read = await readLoop(state);
      if (await applyPendingExecutionReview(runtime, read.recordsBefore))
        continue;
      clearSupersededStepFaults(state, read.snapshot);
      if (read.snapshot.terminal) {
        const stop = await terminalStop(state, read);
        if (stop !== "continue") return stop;
        continue;
      }
      kickBaselineRecheck(state, runtime, recheck, read.recordsBefore);
      const stage = await pollStage(state, read, watch);
      if ("reason" in stage) return stage;
      const outcome = await concernAndWaveEnd(
        state,
        read,
        stage,
        watch,
        heldSince,
        debounceMs,
      );
      if (outcome === "continue") continue;
      return outcome;
    }
  } finally {
    try {
      await recheck.pending;
      await waitForInFlightBaseChecks(runtime.store.goalDir);
    } finally {
      watch.stop();
    }
  }
}
