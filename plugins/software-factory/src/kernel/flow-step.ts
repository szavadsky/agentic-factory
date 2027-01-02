import type { Lease } from "../core/lease-store-types.js";
import { preexistingRed, recordedBaseGates } from "./baseline.js";
import { waitForInFlightBaseChecks } from "./baseline-recheck.js";
import { BASELINE_INFRA_STEP } from "./baseline-state.js";
import { makeCause } from "./cause.js";
import { maybeReloadConfigs } from "./config-reload.js";
import { withCutPreexisting } from "./cut-gates.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import {
  admittedTarget,
  followUpResume,
  isFixTurn,
  isRelaunchStep,
  isTrivialImplementTurn,
  relaunchesDeNovo,
  relaunchRemedy,
  settlerSession,
  stepTarget,
  trivialResumeSession,
} from "./flow-context.js";
import { resumePriors } from "./flow-context-history.js";
import { finishCleanResolve } from "./flow-gates.js";
import { parkTask, taskMeta } from "./flow-meta.js";
import {
  creationConflicts,
  pendingPaths,
  prepareSiblingResolves,
} from "./flow-pending.js";
import { handleStepResult } from "./flow-result.js";
import type { StepRun, TaskActionResult } from "./flow-state.js";
import { StepSlots } from "./flow-step-slots.js";
export { StepSlots } from "./flow-step-slots.js";
import {
  branchSyncDue,
  conflictedRepos,
  recordSyncConflict,
  recordSyncRefusal,
  recordSyncSetupFailure,
  syncTaskBranch,
} from "./flow-sync.js";
import { turnTimeouts } from "./flow-timeouts.js";
import { runTurn, settleAfterTurn, trackedTarget } from "./flow-turn.js";
import { buildVars } from "./flow-turn-vars.js";
import type { AgentGate, AgentLease } from "./flow-types.js";
import { openTaskWorktree } from "./flow-worktree.js";
import { preexistingWithLedger } from "./gate-identity-ledger.js";
import { abortMerge, prepareResolve } from "./merge-conflict.js";
import { taskLeasePriority } from "./next.js";
import { stoppedTaskSettlerStep } from "./pending-signal.js";
import { stepGitAccess } from "./flow-steps.js";
import { isAcceptanceStep, isVerdictStep } from "./review.js";
import type { DrainController } from "./signals.js";
import type {
  AdmittedTier,
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";
import { scriptAdmissionFailure } from "./turn-leases.js";

interface StepDeps {
  runtime: KernelRuntime;
  task: TaskFile;
  state: TaskState;
  step: FlowStep;
  flow: FlowDefinition;
  iteration: number;
  /** The leg admission chose; absent is the alias's primary. */
  tier?: AdmittedTier;
  /** The launch's drain controller, so an operator abort can leave the turn in flight. */
  signals?: DrainController;
  /** The script lease dispatch admission already took for the pre-turn phase. */
  scriptLease?: Lease;
  /** Wakes dispatch when a mid-action slot release lets another task start. */
  notifySlot?: () => void;
  /** Admission gate for the agent slot; a closed or pending gate defers. */
  agentGate?: AgentGate;
  /** Ticket identifying this launch's pending admission against `agentGate`. */
  agentTicket?: number;
  agentLease?: AgentLease;
}

async function openStep(deps: StepDeps): Promise<StepRun | TaskActionResult> {
  const { runtime, task, state, iteration, step, flow, tier, signals } = deps;
  const recordsBeforeOpen = await runtime.store.listRecords();
  const opened = await openTaskWorktree(runtime, task, state, iteration);
  if ("result" in opened) return opened.result;
  // Opening may append the task's cut record; the baseline gate needs it.
  const records = runtime.configs.repo.gateBaseline
    ? await runtime.store.listRecords()
    : recordsBeforeOpen;
  const fix = isFixTurn(flow, state, step.id);
  const amendedFirstTurn = task.revision > 0 && state.turns === 0 && !fix;
  const relaunch = isRelaunchStep(records, task.slug, step.id, task.revision);
  return {
    runtime,
    signals,
    task,
    state,
    iteration,
    step,
    flow,
    records,
    ensured: opened.ensured,
    fix,
    resolveStep: state.resolving === true,
    amendedFirstTurn,
    relaunch,
    relaunchRemedy: relaunch
      ? relaunchRemedy(records, task.slug, step.id, task.revision)
      : undefined,
    /** The kept branch may trail the head: a continuation or an amended slug. */
    keptBranch: task.base !== undefined || amendedFirstTurn,
    pendingResolve: null,
    resolveIsCreation: false,
    resolveIsFirstTurn: false,
    startPoint: opened.ensured.startPoint,
    preexisting: new Set(),
    trivial: false,
    lastCall: false,
    tier,
  };
}

/**
 * A first-turn `base:` conflict resolves in the turn instead of parking: the
 * merge stays in progress and the ask rides the counted turn. A verdict turn
 * must not edit the tree it judges, so it hands the flow one extra dev turn
 * instead of parking; a resumed MERGE_HEAD always resumes so partial work is
 * not lost.
 */
async function initialConflict(
  run: StepRun,
): Promise<TaskActionResult | undefined> {
  const conflicts = creationConflicts(run);
  if (run.resolveStep || conflicts.length === 0) return undefined;
  if (isVerdictStep(run.step) || stepGitAccess(run.step) === "read") {
    await recordSyncConflict(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration, run.flow),
      pendingPaths(run, conflicts),
    );
    return {};
  }
  run.pendingResolve = conflicts;
  run.resolveIsCreation = true;
  run.resolveIsFirstTurn = !run.fix;
  return undefined;
}

/**
 * Syncs the turn's worktree to the goal head; a refused sync waits for the stopped-task settler.
 */
async function syncTurn(run: StepRun): Promise<TaskActionResult | undefined> {
  if (run.resolveStep || run.pendingResolve) return undefined;
  if (run.state.syncRetry) return undefined;
  if (!(await branchSyncDue(run.runtime, run.task))) return undefined;
  const meta = taskMeta(run.task, run.state, run.iteration, run.flow);
  const synced = await syncTaskBranch(run.runtime, meta, run.ensured, {
    recordCurrent: run.keptBranch && run.state.turns === 0,
  });
  if (synced.kind === "refused") {
    // The stopped-task settler answers the refusal even while the worktree still refuses.
    if (isSettlerTurn(run)) return undefined;
    await recordSyncRefusal(run.runtime, meta, synced.detail);
    return {};
  }
  if (synced.kind === "setup-failed") {
    return recordSyncSetupFailure(run.runtime, meta, synced.detail);
  }
  if (synced.kind === "conflict") {
    if (isVerdictStep(run.step) || stepGitAccess(run.step) === "read") {
      await recordSyncConflict(run.runtime, meta, synced.paths);
      return {};
    }
    run.pendingResolve = conflictedRepos(synced.repos);
  }
  run.startPoint = synced.head;
  return undefined;
}

async function prepareBase(
  run: StepRun,
): Promise<TaskActionResult | undefined> {
  const conflict = await initialConflict(run);
  if (conflict) return conflict;
  return syncTurn(run);
}

function isBaseRunRecord(record: StepRecord): boolean {
  return record.step === "baseline" || record.step === BASELINE_INFRA_STEP;
}

/**
 * A clean head resolve commits and gates without a turn; a conflicted one
 * becomes the turn's job. Every repo merges its own fresh head: the primary's
 * conflict is the turn's resolve, a sibling's a pending merge beside it.
 */
async function prepareResolveStage(
  run: StepRun,
): Promise<TaskActionResult | undefined> {
  // Never attribute against a stale/missing background base.
  await waitForInFlightBaseChecks(run.runtime.store.goalDir);
  const records = await run.runtime.store.listRecords();
  const base = recordedBaseGates(records);
  run.preexisting = await preexistingWithLedger(
    run.runtime.store,
    records,
    withCutPreexisting(records, run.task.slug, preexistingRed(base)),
    {
      base,
      task: run.task,
      flows: run.runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(run.runtime),
    },
  );
  if (run.resolveStep) {
    run.records = records;
  } else {
    // The step's snapshot may hold a base record that was still being written:
    // the settled listing replaces every base record it holds.
    run.records = [
      ...run.records.filter((r) => !isBaseRunRecord(r)),
      ...records.filter(isBaseRunRecord),
    ];
  }
  if (!run.resolveStep) return undefined;
  const meta = taskMeta(run.task, run.state, run.iteration, run.flow);
  const prepared = await prepareResolve(
    run.runtime,
    run.ensured.path,
    run.ensured.mergeConflict,
  );
  if (prepared.kind === "error") {
    await parkTask(run.runtime, meta, makeCause("conflict", prepared.cause), {
      step: run.step.id,
      ...(run.state.commit ? { commit: run.state.commit } : {}),
    });
    return {};
  }
  const siblings = await prepareSiblingResolves(run);
  if (siblings.kind === "error") {
    if (prepared.kind === "conflict") await abortMerge(run.ensured.path);
    await parkTask(run.runtime, meta, makeCause("conflict", siblings.cause), {
      step: run.step.id,
      ...(run.state.commit ? { commit: run.state.commit } : {}),
    });
    return {};
  }
  if (siblings.pending.length > 0) run.pendingResolve = siblings.pending;
  if (prepared.kind === "clean") {
    if (run.pendingResolve) return undefined;
    return finishCleanResolve(
      run.runtime,
      run.task,
      meta,
      run.step.id,
      run.ensured.path,
      run.preexisting,
      run.records,
      taskLeasePriority(run.state, run.runtime.configs.process.flows),
    );
  }
  run.resolve = prepared;
  return undefined;
}

/**
 * Whether this turn is the flow's stuck handler answering a pending signal.
 */
function isSettlerTurn(run: StepRun): boolean {
  return (
    run.state.pendingSignal !== undefined &&
    run.step.id === stoppedTaskSettlerStep(run.flow).id
  );
}

/**
 * A trivial goal implements in the front's own session; a review turn and a
 * fix turn resume their own step's session. Everything else starts de novo.
 */
async function chooseSession(
  run: StepRun,
): Promise<TaskActionResult | undefined> {
  const { runtime, task, state, step, iteration, ensured } = run;
  const fresh = stepTarget(runtime, task, state, step.id, run.records);
  run.target =
    run.tier === undefined ? fresh : admittedTarget(runtime, fresh, run.tier);
  run.trivial = isTrivialImplementTurn(runtime, task, state, step.id);
  run.turnCwd = ensured.path;
  if (isSettlerTurn(run)) {
    run.session = await settlerSession(
      runtime,
      task,
      run.target,
      { iteration, round: state.round },
      run.records,
      ensured.path,
    );
  } else if (
    // A relaunch after a harness-reported crash starts de novo: the stored
    // session may be what the harness could not carry (an overgrown tree), and
    // the worktree plus the resume note hold the work. A trivial turn keeps the
    // front's; a recovery-sealed crash keeps its intact session.
    relaunchesDeNovo(run.records, task.slug, step.id, task.revision)
  ) {
    if (
      !run.trivial &&
      resumePriors(run.records, task.slug, step.id).some((r) => r.session)
    ) {
      run.priorSessionDropped = true;
    }
  } else if (
    isAcceptanceStep(step) ||
    (run.relaunch && !run.trivial) ||
    (run.fix && !run.trivial)
  ) {
    ({ session: run.session, dropped: run.droppedSession } =
      await followUpResume(
        runtime,
        task,
        run.target,
        step.id,
        { iteration, round: state.round },
        run.records,
        ensured.path,
      ));
  }
  if (!run.trivial) return undefined;
  const resumed = await trivialResumeSession(
    runtime,
    task,
    run.records,
    run.fix,
  );
  if ("cause" in resumed) {
    await parkTask(
      runtime,
      taskMeta(task, state, iteration, run.flow),
      resumed.cause,
      {
        step: step.id,
        ...(state.commit ? { commit: state.commit } : {}),
      },
    );
    return {};
  }
  run.session = resumed.session;
  run.sessionForeign = resumed.foreign === true;
  run.turnCwd = run.session.cwd;
  return undefined;
}

async function runStepBody(
  deps: StepDeps,
  slots: StepSlots,
): Promise<TaskActionResult> {
  try {
    await slots.holdScript(true);
    await maybeReloadConfigs(deps.runtime, {
      iteration: deps.iteration,
      slug: deps.task.slug,
      round: deps.state.round,
    });
    const opened = await openStep(deps);
    if (!("ensured" in opened)) return opened;
    const run = opened;
    const conflict = await prepareBase(run);
    if (conflict) return conflict;
    const resolve = await prepareResolveStage(run);
    if (resolve) return resolve;
    const session = await chooseSession(run);
    if (session) return session;
    await buildVars(run);
    run.timeouts = turnTimeouts(run);
    const turnTarget = run.target;
    if (
      turnTarget !== undefined &&
      !(await slots.enterAgent(turnTarget, (admitted) => {
        run.target = admitted;
      }))
    ) {
      return { deferred: true };
    }
    const target = trackedTarget(run);
    let admission: TaskActionResult | undefined;
    const result = await runTurn(
      run,
      target,
      async () => {
        try {
          await slots.enterScript();
        } catch (error) {
          admission = scriptAdmissionFailure(error);
          if (admission === undefined) throw error;
          // A turn that already ran must commit its edits even without a script slot.
        }
      },
      slots,
    );
    if (admission !== undefined) return admission;
    // An operator-aborted turn has settled and committed above; no gates or park
    // run on it — the relaunch dispatches the step again from the committed tree.
    if (run.signals?.aborted === true) return { cancelled: true };
    const settled = await settleAfterTurn(run, result);
    if (settled) return settled;
    return await handleStepResult(
      run.runtime,
      run.task,
      run.step,
      run.state,
      run.flow,
      run.iteration,
      run.ensured.path,
      run.preexisting,
      run.records,
      result.record,
      result.record.stop,
      result.outcome,
    );
  } catch (error) {
    const result = scriptAdmissionFailure(error);
    if (result === undefined) throw error;
    return result;
  } finally {
    slots.dispose();
  }
}

/** One agent step: prepare, turn, settle, then the record's step contract. */
export async function runStep(deps: StepDeps): Promise<TaskActionResult> {
  const slots = new StepSlots(
    deps.runtime,
    deps.step.semaphores,
    deps.notifySlot,
    deps.scriptLease,
    deps.agentGate,
    deps.agentTicket,
    deps.agentLease,
    {
      priority: taskLeasePriority(
        deps.state,
        deps.runtime.configs.process.flows,
      ),
      signal: (deps.signals ?? deps.runtime.signals)?.signal,
    },
  );
  return slots.runInLeaseContext(() => runStepBody(deps, slots));
}
