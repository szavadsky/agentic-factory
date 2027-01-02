/**
 * The launch loop: bounded iterations that hand one `IterationRun` through the
 * phase helpers, and the derived result the launch stops with. Setup lives in
 * `launch-setup.ts`; the phases in `launch-phases.ts`.
 */

import * as path from "node:path";

import { currentLaunchId } from "../core/seam-marker.js";
import { hostOs } from "../core/os/index.js";
import { logger } from "../core/logger.js";
import { runInSandbox } from "../core/sandbox.js";
import { errorMessage } from "../core/text.js";
import { writeArtifactLsp } from "./artifact-lsp.js";
import { formatCause, makeCause } from "./cause.js";
import { applyPendingExecutionReview } from "./execution-review-apply.js";
import { isLaunchInfraOutage } from "./fault-class.js";
import { fieldDescriptionsFromLibrary } from "./field-descriptions.js";
import { deriveForRuntime } from "./runtime-derive.js";
import {
  hasStopFile,
  infraWaitLimitMessage,
  launchStopOrBound,
  stopFileCause,
  waitForInfraRetry,
} from "./launch-bounds.js";
import { safeSummary } from "./launch-facts.js";
import {
  activeEpics,
  pendingCall,
  pendingCallCause,
} from "./architect-call.js";
import { prepareIteration, runIteration } from "./launch-phases.js";
import { hasOwnerOnlyFault } from "./owner-only-faults.js";
import { steersWaiting } from "./launch-resume.js";
import type { GoalRun, IterationRun } from "./launch-run.js";
import { prepareLaunch, recoverOrInfra } from "./launch-setup.js";
import { PREFLIGHT_STEPS } from "./recovery.js";
import type { PreparedLaunch } from "./launch-setup.js";
import { drainHeldNotes } from "./mailbox.js";
import { landStoreCommits } from "./store-backend.js";
import { startTester } from "./tester.js";
import { startPeriodicReports } from "./reports/periodic.js";
import { statusSource, refreshStatus } from "./status.js";
import type { StatusStop } from "./status.js";
import type { LaunchResult, RunGoalOptions } from "./launch-types.js";
import type { State } from "./types.js";
import { sweepWorktrees } from "./worktree.js";

async function preIterationStop(run: GoalRun): Promise<boolean> {
  if (run.signals.shouldStop()) return true;
  const stopped = await launchStopOrBound({
    runtime: run.runtime,
    records: await run.store.listRecords(),
    launchStartedAt: run.launchStartedAt,
    launchSeqAfter: run.launchSeqAfter,
  });
  if (!stopped) return false;
  run.ended = stopped.ended;
  run.stopCause = stopped.cause;
  return true;
}

async function handleInfraWait(
  run: GoalRun,
  it: IterationRun,
): Promise<boolean> {
  if (
    run.ended !== "infra" ||
    hasOwnerOnlyFault(run.runtime) ||
    run.runtime.configs.run.onInfra === "stop" ||
    run.signals.shouldStop()
  ) {
    return false;
  }
  if (hasStopFile(run.runtime)) {
    // A step's own outage wait already honored the stop file; report it as
    // the operator stop it was.
    run.ended = "stop-file";
    run.stopCause = stopFileCause(run.runtime);
    return false;
  }
  if (!isLaunchInfraOutage(it)) {
    // A deterministic fault never waits out a pause; a launch bound reached
    // meanwhile still reports as the stop.
    const stopped = await launchStopOrBound({
      runtime: run.runtime,
      records: await run.store.listRecords(),
      launchStartedAt: run.launchStartedAt,
      launchSeqAfter: run.launchSeqAfter,
    });
    if (stopped) {
      run.ended = stopped.ended;
      run.stopCause = stopped.cause;
    }
    return false;
  }
  const waited = await waitForInfraRetry({
    runtime: run.runtime,
    signals: run.signals,
    launchStartedAt: run.launchStartedAt,
    sleep: run.sleep,
  });
  if (waited === "retry") {
    run.ended = undefined;
    run.stopCause = undefined;
    return true;
  }
  if (waited === "stop-file") {
    run.ended = "stop-file";
    run.stopCause = stopFileCause(run.runtime);
  } else if (waited === "wall") {
    run.ended = "launch-bound";
    run.stopCause = makeCause(
      "budget",
      `launch wall limit ${run.runtime.limits.launchWallMs}ms reached`,
    );
  } else if (waited === "limit") {
    run.ended = "infra";
    run.stopCause = makeCause("boundary", infraWaitLimitMessage(run.runtime));
  }
  return false;
}

async function runIterations(run: GoalRun): Promise<void> {
  while (run.loopIndex < run.runtime.limits.iterations) {
    if (await preIterationStop(run)) return;
    await applyPendingExecutionReview(run.runtime);
    const before = deriveForRuntime(
      run.runtime,
      await run.store.listTasks(),
      await run.store.listRecords(),
    );
    if (
      before.terminal &&
      !(before.goal === "blocked" && (await steersWaiting(run.store)))
    )
      return;
    const it = await prepareIteration(run, before);
    let outcome: "continue" | "stop" | "giveBack";
    try {
      outcome = await runIteration(it);
    } catch (err) {
      await safeSummary(
        run.runtime,
        Math.max(1, it.iteration),
        it.humanInterventions,
        makeCause("error", (err as Error).message),
      );
      throw err;
    }
    if (outcome === "stop") {
      if (await handleInfraWait(run, it)) continue;
      return;
    }
    if (outcome === "giveBack") run.iterations -= 1;
    else run.loopIndex += 1;
  }
}

function launchStop(run: GoalRun, state: State): LaunchResult["stop"] {
  if (run.signals.interruptedBy || run.ended === "cancelled")
    return "interrupted";
  // The promote barrier outranks the derived goal: the launch stopped for the
  // operator even when the promote task was the last open work.
  if (run.ended === "promote") return "promote";
  if (state.goal === "done") return "done";
  if (state.goal === "blocked") return "blocked";
  if (run.ended === "stop-file") return "stop-file";
  if (run.ended === "launch-bound") return "launch-bound";
  return run.ended === "infra" ? "infra" : "iteration-limit";
}

/** The snapshot field that makes the dashboard badge follow this launch's stop. */
function statusStop(result: LaunchResult): StatusStop {
  return {
    reason: result.stop,
    ...(result.cause ? { cause: result.cause } : {}),
    ...(result.interruptedBy ? { interruptedBy: result.interruptedBy } : {}),
  };
}

async function launchResult(
  opts: RunGoalOptions,
  run: GoalRun,
): Promise<LaunchResult> {
  const tasks = await run.store.listTasks();
  const records = await run.store.listRecords();
  const state = deriveForRuntime(run.runtime, tasks, records);
  const stop = launchStop(run, state);
  const call =
    stop === "iteration-limit" && run.stopCause === undefined
      ? pendingCall(records, activeEpics(state))
      : undefined;
  return {
    goal: opts.goal,
    iterations: run.iterations,
    state,
    lastSummary: run.lastSummary,
    stop,
    cause: run.stopCause
      ? formatCause(run.stopCause)
      : call
        ? formatCause(pendingCallCause(call))
        : undefined,
    interruptedBy: run.signals.interruptedBy,
    recoveredRecords: run.recoveredRecords,
  };
}

const LAUNCH_NICENESS = 10;

/**
 * One launch: configs, goal lock, pre-flight, crash recovery, bounded
 * iterations, one metrics file + one summary per iteration. State is always
 * derived; relaunching after a kill runs the same code path.
 */
export async function runGoal(opts: RunGoalOptions): Promise<LaunchResult> {
  // Once, before any child spawns: every turn, gate and test inherits it, so
  // the operator's shell stays responsive at full width.
  (opts.os ?? hostOs()).lowerPriority(opts.niceness ?? LAUNCH_NICENESS);
  const prepared = await prepareLaunch(opts);
  return runInSandbox(prepared.setup.configs.run.sandbox, () =>
    runPreparedLaunch(opts, prepared),
  );
}

/** The launch body; every child inherits the configured wrapper. */
async function runPreparedLaunch(
  opts: RunGoalOptions,
  prepared: PreparedLaunch,
): Promise<LaunchResult> {
  const { setup, store, runtime, signals } = prepared;
  // Reports run on their own timers from here, recovery's turns included.
  const reports = startPeriodicReports(runtime);
  try {
    // The artifact folder carries the schemas and one LSP config for editors
    // and any harness rooted there, written before recovery's infra consult
    // and the first turn starts.
    const flowOutcomePaths = Object.values(
      setup.configs.process.flows ?? {},
    ).flatMap((flow) =>
      flow.steps
        .map((step) => step.outcomePath)
        .filter((p): p is string => typeof p === "string" && p.length > 0),
    );
    await writeArtifactLsp(
      setup.paths.goalDir,
      setup.paths.recordsDir,
      flowOutcomePaths,
      fieldDescriptionsFromLibrary(runtime.prompts),
    );
    // Under the goal lock every unended record is dead, and recovery closes
    // them all.
    const interrupted = (await store.listRecords()).filter(
      (r) =>
        !r.endedAt &&
        !(
          PREFLIGHT_STEPS.has(r.step) && r.owner?.launchId === currentLaunchId()
        ),
    ).length;
    const recovered = await recoverOrInfra(runtime, opts, interrupted);
    if (recovered) {
      await drainHeldNotes(store);
      // This launch stopped before its first turn; the stored snapshot must
      // name that stop too, and settle on the goal branch like any other.
      await refreshStatus(
        statusSource(runtime),
        `recovered launch ${setup.paths.goalDir}`,
        statusStop(recovered),
      );
      await reports.close(statusStop(recovered));
      await landStoreCommits(setup.paths, { store });
      await prepared.finish();
      return recovered;
    }
    const existingRecords = await store.listRecords();
    const relaunch = existingRecords.some(
      (r) => r.iteration > 0 && r.step !== "task-quarantine",
    );
    const launchSeqAfter = existingRecords.reduce(
      (max, r) => Math.max(max, r.seq),
      0,
    );
    const run: GoalRun = {
      runtime,
      signals,
      store,
      relaunch,
      iterations: 0,
      loopIndex: 0,
      resumeForcedOff: false,
      launchStartedAt: runtime.launchStartedAt ?? (opts.now ?? Date.now)(),
      launchSeqAfter,
      sleep: opts.sleep,
      recoveredRecords: interrupted,
    };
    const tester = await startTester(runtime, prepared.slowFastMode);
    const dashboard = await opts.startDashboard?.({
      goal: opts.goal,
      goalDir: setup.paths.goalDir,
      recordsDir: setup.paths.recordsDir,
      sessionsDir: path.join(setup.paths.sessionsDir, opts.goal),
      config: runtime.configs.run.dashboard,
      taskTypes: runtime.configs.process.taskTypes,
    });
    try {
      await runIterations(run);
    } finally {
      await tester?.stop();
      await dashboard?.stop();
    }
    await drainHeldNotes(store);
    const result = await launchResult(opts, run);
    await reports.close(statusStop(result));
    // The dashboard reads the stored snapshot, so the final stop is written
    // before the launch's writes settle on the goal branch.
    await refreshStatus(
      statusSource(runtime),
      `launch end ${setup.paths.goalDir}`,
      statusStop(result),
    );
    await landStoreCommits(setup.paths, { store });
    // Every end sweeps: an interrupted or bounded launch must not leave the
    // terminal trees the next launch would only clear after its pre-flight.
    await sweepWorktrees(runtime);
    await prepared.finish();
    return result;
  } catch (err) {
    try {
      await reports.stop();
      await prepared.finish();
    } catch (cleanupError) {
      logger.warn(
        `[factory] launch cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    throw err;
  }
}
