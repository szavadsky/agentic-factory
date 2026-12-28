import type { Release } from "../core/semaphores-types.js";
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
import {
  branchSyncDue,
  conflictedRepos,
  recordSyncConflict,
  syncTaskBranch,
} from "./flow-sync.js";
import { turnTimeouts } from "./flow-timeouts.js";
import { runTurn, settleAfterTurn, trackedTarget } from "./flow-turn.js";
import { buildVars } from "./flow-turn-vars.js";
import type {
  AgentGate,
  AgentLease,
  AgentSlotLease,
  ResolvedTier,
  TurnTarget,
} from "./flow-types.js";
import { openTaskWorktree } from "./flow-worktree.js";
import { preexistingWithLedger } from "./gate-identity-ledger.js";
import { abortMerge, prepareResolve } from "./merge-conflict.js";
import { taskLeasePriority } from "./next.js";
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import { isAcceptanceStep, isVerdictStep } from "./review.js";
import type { DrainController } from "./signals.js";
import {
  acquireAgentSlot,
  acquireScriptSlot,
  invalidateAgentGate,
  releaseAgentGate,
  releaseSlot,
} from "./turn-slots.js";
import type {
  AdmittedTier,
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  TaskFile,
  TaskState,
} from "./types.js";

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
  /** Script slot dispatch admission already took for the pre-turn script phase. */
  scriptRelease?: Release;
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
    resolveStep: step.id === "resolve",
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
  if (isVerdictStep(run.step)) {
    await recordSyncConflict(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration),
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
 * Every turn starts from a tree that includes the current goal head. A clean
 * merge is committed and recorded as the turn's baseline. A conflict on a
 * productive (dev) step stays in flight for this turn to resolve; a verdict
 * turn cannot edit the tree it judges, so the flow gets one extra dev turn
 * instead. An already-up-to-date head merges nothing, a dirty tree is committed
 * by the sync first.
 */
async function syncTurn(run: StepRun): Promise<TaskActionResult | undefined> {
  if (run.resolveStep || run.pendingResolve) return undefined;
  if (!(await branchSyncDue(run.runtime, run.task))) return undefined;
  const meta = taskMeta(run.task, run.state, run.iteration);
  const synced = await syncTaskBranch(run.runtime, meta, run.ensured, {
    recordCurrent: run.keptBranch && run.state.turns === 0,
  });
  if (synced.kind === "refused") return {};
  if (synced.kind === "conflict") {
    if (isVerdictStep(run.step)) {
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
    const seen = new Set(run.records.map((r) => r.seq));
    run.records = [
      ...run.records,
      ...records.filter(
        (r) =>
          (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
          !seen.has(r.seq),
      ),
    ];
  }
  if (!run.resolveStep) return undefined;
  const meta = taskMeta(run.task, run.state, run.iteration);
  const prepared = await prepareResolve(
    run.runtime,
    run.ensured.path,
    run.ensured.mergeConflict,
  );
  if (prepared.kind === "error") {
    await parkTask(run.runtime, meta, makeCause("conflict", prepared.cause), {
      step: "resolve",
      ...(run.state.commit ? { commit: run.state.commit } : {}),
    });
    return {};
  }
  const siblings = await prepareSiblingResolves(run);
  if (siblings.kind === "error") {
    if (prepared.kind === "conflict") await abortMerge(run.ensured.path);
    await parkTask(run.runtime, meta, makeCause("conflict", siblings.cause), {
      step: "resolve",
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
  if (isStoppedTaskSettlerStep(step)) {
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
    await parkTask(runtime, taskMeta(task, state, iteration), resumed.cause, {
      step: step.id,
      ...(state.commit ? { commit: state.commit } : {}),
    });
    return {};
  }
  run.session = resumed.session;
  run.sessionForeign = resumed.foreign === true;
  run.turnCwd = run.session.cwd;
  return undefined;
}

export class StepSlots {
  private script?: Release;
  private lease?: AgentSlotLease;
  private readonly agentGate?: AgentGate;
  private agentTicket?: number;
  private readonly agentLease?: AgentLease;

  constructor(
    private readonly runtime: KernelRuntime,
    private readonly stepSemaphores: FlowStep["semaphores"],
    private readonly notify?: () => void,
    initialScript?: Release,
    agentGate?: AgentGate,
    agentTicket?: number,
    agentLease?: AgentLease,
  ) {
    this.script = initialScript;
    this.agentGate = agentGate;
    this.agentTicket = agentTicket;
    this.agentLease = agentLease;
  }

  async holdScript(): Promise<void> {
    if (this.script !== undefined) return;
    this.script = await acquireScriptSlot(this.runtime);
  }

  async enterAgent(
    target: TurnTarget,
    admitted: (target: TurnTarget) => void,
  ): Promise<boolean> {
    if (target.tiers.length === 0) return true;
    this.releaseScript();
    const lease = await acquireAgentSlot(
      this.runtime,
      target,
      this.stepSemaphores,
      this.notify,
    );
    if (lease === undefined) return false;
    releaseAgentGate(this.agentGate, this.agentTicket);
    this.agentTicket = undefined;
    this.lease = lease;
    if (this.agentLease !== undefined) {
      this.agentLease.release = lease.release;
      this.agentLease.acquired = true;
    }
    admitted(lease.target);
    this.notify?.();
    return true;
  }

  tryUseTier(tier: ResolvedTier): boolean {
    return this.lease === undefined || this.lease.tryUseTier(tier);
  }

  async useTier(tier: ResolvedTier, signal?: AbortSignal): Promise<void> {
    await this.lease?.useTier(tier, signal);
  }

  async enterScript(): Promise<void> {
    this.releaseAgent();
    await this.holdScript();
  }

  releaseAgent(): void {
    const lease = this.lease;
    if (lease === undefined) return;
    this.lease = undefined;
    if (this.agentLease !== undefined) this.agentLease.release = undefined;
    invalidateAgentGate(this.agentGate);
    lease.release();
    this.notify?.();
  }

  releaseScript(): void {
    this.script = releaseSlot(this.script, this.notify);
  }

  dispose(): void {
    this.releaseAgent();
    releaseAgentGate(this.agentGate, this.agentTicket);
    this.agentTicket = undefined;
    this.script = releaseSlot(this.script, undefined);
  }
}

/** One agent step: prepare, turn, settle, then the record's step contract. */
export async function runStep(deps: StepDeps): Promise<TaskActionResult> {
  const slots = new StepSlots(
    deps.runtime,
    deps.step.semaphores,
    deps.notifySlot,
    deps.scriptRelease,
    deps.agentGate,
    deps.agentTicket,
    deps.agentLease,
  );
  try {
    await slots.holdScript();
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
    let result: Awaited<ReturnType<typeof runTurn>>;
    let failed = false;
    try {
      result = await runTurn(run, target, () => slots.enterScript(), slots);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!failed) await slots.holdScript();
    }
    // An operator-aborted turn has settled and committed above; no gates or park
    // run on it — the relaunch dispatches the step again from the committed tree.
    if (run.signals?.aborted === true) return { cancelled: true };
    const settled = await settleAfterTurn(run, result);
    if (settled) return settled;
    return handleStepResult(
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
  } finally {
    slots.dispose();
  }
}
