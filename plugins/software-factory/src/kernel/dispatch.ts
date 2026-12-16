/**
 * The dispatch facade: one iteration's loop (`next` proposes, admission
 * disposes) and the public result/options. The rule modules are
 * `dispatch-{state,holds,start,poll,admit,end}.ts`.
 */

import { logger } from "../core/logger.js";
import { checkBase } from "./baseline.js";
import {
  hasInfraBaseline,
  maybeStartBaselineRechecks,
  waitForInFlightBaseChecks,
} from "./baseline-recheck.js";
import { runBoundary } from "./boundary.js";
import { answerSettledSpikeSteers } from "./boundary-spike.js";
import { makeCause } from "./cause.js";
import {
  handOrphanedSkipsToArchitect,
  orphanedCicdSkips,
  settleCicdSkips,
} from "./cicd-repair.js";
import { derive } from "./derive.js";
import { admitAction, updateDrain } from "./dispatch-admit.js";
import { runConcernAndAdmitPass } from "./dispatch-concerns.js";
import { drainForPromote, waveEnd } from "./dispatch-end.js";
import {
  answerStoredTaskSteers,
  pollErrorResult,
  pollSteers,
  waitForBatch,
} from "./dispatch-poll.js";

import { drainsOf, readInitialHolds, settledTurns } from "./dispatch-state.js";
import type {
  DispatchOptions,
  DispatchResult,
  DispatchState,
  PollStage,
  SleepFn,
  SteerWatch,
} from "./dispatch-types.js";
import { createSteerWatch, STEER_DEBOUNCE_MS } from "./dispatch-watch.js";
import { classifyInfraFault } from "./fault-class.js";
import { taskTypeBlocked } from "./infra-handling.js";
import { hasStopFile, stopFileCause } from "./launch-bounds.js";
import { scanInbox } from "./mailbox.js";
import { next } from "./next.js";
import { reconcileInFlightRecords } from "./recovery.js";
import { LiveSteerSessions } from "./sessions.js";
import { defaultSleep } from "./sleep.js";
import type { Action, KernelRuntime, TaskFile } from "./types.js";

export { INFRA_REDISPATCH_DELAYS_MS } from "./dispatch-start.js";
export type {
  DispatchOptions,
  DispatchResult,
  DrainedEpic,
} from "./dispatch-types.js";
export { waitForBatch };

/** The iteration's initial state, started set and holds; a hold read failure ends it. */
async function prepareDispatch(
  runtime: KernelRuntime,
  opts: DispatchOptions,
): Promise<DispatchState | DispatchResult> {
  const initialTasks = await runtime.store.listTasks();
  const { records: initialRecords } = await reconcileInFlightRecords(
    runtime,
    new Set(),
    await runtime.store.listRecords(),
  );
  const initial = derive(
    initialTasks,
    initialRecords,
    runtime.configs.process.flows,
  );
  const iteration = opts.iteration ?? Math.max(1, initial.iteration);
  const state: DispatchState = {
    runtime,
    opts,
    iteration,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(
      initialRecords
        .filter(
          (r) => r.iteration === iteration && r.actor === "agent" && r.slug,
        )
        .map((r) => r.slug!),
    ),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(opts.seenSteers ?? []),
    concernTurnInFlight: false,
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: opts.sleep ?? defaultSleep,
    now: opts.now ?? Date.now,
    launchStartedAt: opts.launchStartedAt ?? Date.now(),
    launchSeqAfter: opts.launchSeqAfter ?? 0,
    usdLimit: runtime.limits.iterationUsd,
  };
  const failed = await readInitialHolds(state, initialTasks, initialRecords);
  return failed ?? state;
}

async function settleRunning(state: DispatchState): Promise<void> {
  await Promise.allSettled([...state.running.values()].map((r) => r.promise));
}

/** Pipeline seq needing an architect consult, if the concern waits for one. */
function unhandledConcernPipelineSeq(
  state: DispatchState,
  concern: import("./types.js").State["cicdConcern"],
): number | undefined {
  if (concern?.needsArchitect !== true) return undefined;
  if (concern.pipelineSeq === undefined) return undefined;
  if (state.cicdArchitectHandledSeq === concern.pipelineSeq) return undefined;
  return concern.pipelineSeq;
}

/** Whether a stop, drain or cancellation forbids a CI/CD architect consult. */
function cicdArchitectBlocked(state: DispatchState): boolean {
  return (
    state.cancelled ||
    state.drain !== undefined ||
    hasStopFile(state.runtime) ||
    state.opts.signals?.shouldStop() === true
  );
}

/**
 * When `dev-pipeline` reports `architect design needed`, or a repair closed
 * without merging leaves orphaned skips, invokes the architect immediately
 * without waiting for a free development slot or cancelling in-flight turns.
 * A failed-repair consult hands its orphans to the architect plan work, so the
 * next pass sees no orphan and no second consult runs for the same repair.
 */
async function maybeRunCicdArchitect(
  state: DispatchState,
  snapshot: import("./types.js").State,
): Promise<DispatchResult | "continue" | undefined> {
  const concernSeq = unhandledConcernPipelineSeq(state, snapshot.cicdConcern);
  const orphans = orphanedCicdSkips(state.runtime.store.goalDir, snapshot);
  if (concernSeq === undefined && orphans.length === 0) return undefined;
  if (cicdArchitectBlocked(state)) return undefined;
  if (concernSeq !== undefined) state.cicdArchitectHandledSeq = concernSeq;
  const drained = drainsOf(state);
  const boundary = await runBoundary(state.runtime, {
    relaunch: false,
    digest: false,
    iteration: state.iteration,
    cicdArchitect: true,
    launchReason: "concerns",
    ...(drained.length > 0 ? { drainedEpics: drained } : {}),
  });
  for (const id of boundary.seenSteers) state.seenSteers.add(id);
  const currentTurns = async () =>
    settledTurns(await state.runtime.store.listRecords(), state.iteration);
  if (boundary.stoppedByFile) {
    await settleRunning(state);
    return {
      reason: "stop-file",
      cause: stopFileCause(state.runtime),
      turns: await currentTurns(),
      taskTurnsStarted: state.taskTurnsStarted,
      allReadyHeld: false,
      ...(drained.length > 0 ? { drainedEpics: drained } : {}),
    };
  }
  if (boundary.stop) {
    await settleRunning(state);
    return {
      reason: "infra",
      cause: makeCause(
        "boundary",
        boundary.stop.details
          ? `${boundary.stop.cause}: ${boundary.stop.details}`
          : boundary.stop.cause,
      ),
      infraOutage: classifyInfraFault(boundary.stop.cause) === "outage",
      turns: await currentTurns(),
      taskTurnsStarted: state.taskTurnsStarted,
      allReadyHeld: false,
      ...(drained.length > 0 ? { drainedEpics: drained } : {}),
    };
  }
  if (orphans.length > 0) {
    await handOrphanedSkipsToArchitect(state.runtime.store, snapshot);
  }
  if (boundary.decision === "done" || boundary.decision === "blocked") {
    await settleRunning(state);
    return {
      reason: "boundary",
      cause: makeCause(
        "boundary",
        boundary.cause ?? `architect decided ${boundary.decision}`,
      ),
      turns: await currentTurns(),
      taskTurnsStarted: state.taskTurnsStarted,
      allReadyHeld: false,
      ...(drained.length > 0 ? { drainedEpics: drained } : {}),
    };
  }
  return "continue";
}

async function runAdmitPass(
  state: DispatchState,
  stage: PollStage,
  read: LoopRead,
  watch: SteerWatch,
  wakeMs?: number,
): Promise<DispatchResult | "continue" | undefined> {
  drainForPromote(state, stage.snapshot);
  await settleCicdSkips(state.runtime, stage.snapshot);
  const settledInline = await admitWave(state, stage, read);
  const cicdArchitect = await maybeRunCicdArchitect(state, stage.snapshot);
  if (cicdArchitect !== undefined) return cicdArchitect;
  if (state.running.size > 0) {
    // The watch's wake breaks the wait when a steer has sat long enough:
    // the next pass claims it and runs its PM turn before these end.
    await Promise.race([
      ...state.running.values().map((r) => r.promise),
      watch.wake(),
      // The concern debounce wake breaks the wait the same way, so a due
      // concern turn never waits for a running task to settle first.
      ...(wakeMs !== undefined
        ? [waitForBatch(wakeMs, watch, state.sleep)]
        : []),
    ]);
    return "continue";
  }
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
    snapshot: derive(tasks, recordsBefore, state.runtime.configs.process.flows),
  };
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
  // A steer PM turn is an agent record written after the first read; re-read
  // so it prices into this iteration's brake like every other PM turn.
  const records = polled.steerTurn
    ? await state.runtime.store.listRecords()
    : read.recordsBefore;
  const turnsUsed = settledTurns(records, state.iteration);
  let tasks = read.tasks;
  let snapshot = read.snapshot;
  if (polled.steerTurn) {
    tasks = await state.runtime.store.listTasks();
    snapshot = derive(tasks, records, state.runtime.configs.process.flows);
  }
  await updateDrain(state, polled, records, turnsUsed);
  return { polled, records, turnsUsed, tasks, snapshot };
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
): Promise<boolean> {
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
  let settledInline = false;
  for (const action of candidates) {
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
  const prepared = await prepareDispatch(runtime, opts);
  if ("reason" in prepared) return prepared;
  const state = prepared;
  const debounceMs = runtime.limits.steerDebounceMs ?? STEER_DEBOUNCE_MS;
  const heldSince: { value: number | undefined } = { value: undefined };
  const watch = createSteerWatch(runtime.store, state.seenSteers, {
    ...(opts.steerWatchTickMs !== undefined
      ? { tickMs: opts.steerWatchTickMs }
      : {}),
    now: state.now,
    debounceMs,
    deliver: (steer) => state.liveSteers.inject(steer),
  });
  let pendingRecheck: Promise<void> | undefined;
  const kickRecheck = (records: LoopRead["recordsBefore"]): void => {
    if (pendingRecheck !== undefined) return;
    if (!hasInfraBaseline(records, runtime.repoPaths)) return;
    pendingRecheck = maybeStartBaselineRechecks({
      configs: runtime.configs,
      store: runtime.store,
      repoPaths: runtime.repoPaths,
      records,
      now: state.now,
      runCheck: checkBase,
    }).then(
      () => {
        pendingRecheck = undefined;
      },
      (error) => {
        logger.warn(
          `[factory] baseline recheck scan failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        pendingRecheck = undefined;
      },
    );
  };
  try {
    for (;;) {
      const read = await readLoop(state);
      if (read.snapshot.terminal) {
        await settleRunning(state);
        // A final settle must answer its spike steer before the launch stops:
        // a terminal goal never reaches the boundary that would answer it.
        await answerSettledSteersAtStop(state);
        const drained = drainsOf(state);
        return {
          reason: "terminal",
          turns: settledTurns(read.recordsBefore, state.iteration),
          taskTurnsStarted: state.taskTurnsStarted,
          allReadyHeld: false,
          ...(drained.length > 0 ? { drainedEpics: drained } : {}),
        };
      }
      kickRecheck(read.recordsBefore);
      const stage = await pollStage(state, read, watch);
      if ("reason" in stage) return stage;
      // The debounced/fast-path concern turn is the wave-end stall route in
      // concerns mode, awaited here so the two triggers never overlap: a turn
      // that ran closes the pass on a fresh read, like a steer turn.
      const concernAdmit = await runConcernAndAdmitPass(
        state,
        stage,
        watch,
        heldSince,
        debounceMs,
        (wakeMs) => runAdmitPass(state, stage, read, watch, wakeMs),
      );
      if (concernAdmit === "continue") continue;
      if (concernAdmit !== undefined) return concernAdmit;
      const ended = await waveEnd(
        state,
        read.snapshot,
        stage.turnsUsed,
        read.runningAtRead,
      );
      if (ended === "continue") continue;
      // A terminal script step settles inside this wave, after the poll read;
      // answer its steer here because the wave may end without another pass.
      await answerSettledSteersAtStop(state);
      return ended;
    }
  } finally {
    try {
      await pendingRecheck;
      await waitForInFlightBaseChecks(runtime.store.goalDir);
    } finally {
      watch.stop();
    }
  }
}
