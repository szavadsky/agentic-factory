/**
 * Side effects a finished turn settles: stop transport results, ending
 * concerns, upscope escalation, last-call debt, the park or finish the pure
 * engine derives for this turn, and the gates its derived phase still owes.
 * The turn's next step is dispatched from that derived state.
 */
import { CLEANLINESS_STEP } from "./cleanliness.js";
import { derive } from "./derive.js";
import { escalateFrontClassToBigger, readFrontClass } from "./flow-context.js";
import { runTaskGates } from "./flow-gates.js";
import { taskMeta } from "./flow-meta.js";
import type { TaskActionResult } from "./flow-state.js";
import type { TaskMeta } from "./flow-types.js";
import {
  branchSyncDue,
  recordSyncConflict,
  recordSyncRefusal,
  recordSyncSetupFailure,
  syncTaskBranch,
} from "./flow-sync.js";
import { taskLeasePriority } from "./next.js";
import {
  type Decision,
  decisionCause,
  type OutputKind,
  outputKindForName,
  taskOutputKindForStep,
} from "./output-kind.js";
import {
  isLastStoppedTaskSettlerCall,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import {
  appendDebt,
  appendEndingConcern,
  appendFinish,
  appendPark,
} from "./record.js";
import { isLastReviewCall, launchCounts } from "./review.js";
import type {
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";
import { reclaimTaskTree, taskBranchNameIfKnown } from "./worktree.js";

/** The output kind for this turn: conflict and settler turns use their own roles. */
function stepOutputKind(
  step: FlowStep,
  flow: FlowDefinition,
  state: TaskState,
) {
  const role =
    state.resolving === true
      ? ("general" as const)
      : state.pendingSignal !== undefined &&
          step.id === stoppedTaskSettlerStep(flow).id
        ? ("settler" as const)
        : undefined;
  return taskOutputKindForStep(
    step,
    undefined,
    role === undefined ? {} : { role },
  );
}

/** The output kind the turn ran under: its recorded kind when it has one. */
function turnOutputKind(
  step: FlowStep,
  flow: FlowDefinition,
  state: TaskState,
  record: StepRecord,
): OutputKind {
  return record.outputKind !== undefined
    ? outputKindForName(record.outputKind)
    : stepOutputKind(step, flow, state);
}

interface StopResults {
  infra?: TaskActionResult;
  cancelled?: TaskActionResult;
}

function stopResults(stop: StepRecord["stop"]): StopResults {
  return {
    ...(stop?.kind === "infra"
      ? {
          infra: {
            infra: {
              cause: stop.cause,
              ...(stop.details ? { details: stop.details } : {}),
            },
          },
        }
      : {}),
    ...(stop?.kind === "cancelled" ? { cancelled: { cancelled: true } } : {}),
  };
}

function fallback(results: StopResults): TaskActionResult {
  return results.infra ?? results.cancelled ?? {};
}

/**
 * Settles one finished turn: transport stop results, ending concerns, upscope
 * escalation, last-call debt, the derived park or finish, and owed gates.
 */
export async function handleStepResult(
  runtime: KernelRuntime,
  task: TaskFile,
  step: FlowStep,
  state: TaskState,
  flow: FlowDefinition,
  iteration: number,
  worktree: string,
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  record: StepRecord,
  stop: StepRecord["stop"],
  outcome: StepRecord["outcome"],
): Promise<TaskActionResult> {
  const meta = taskMeta(task, state, iteration, flow);
  const results = stopResults(stop);
  if (results.infra && !outcome) return results.infra;
  if (results.cancelled && !outcome) return results.cancelled;
  if (stop?.kind === "truncated") return {};
  const kind =
    outcome !== undefined
      ? turnOutputKind(step, flow, state, record)
      : undefined;
  const decision =
    outcome !== undefined && kind !== undefined
      ? kind.decide(outcome)
      : undefined;
  if (outcome !== undefined && kind !== undefined) {
    await settleTurnSideEffects(
      runtime,
      task,
      step,
      state,
      flow,
      meta,
      record,
      kind,
      outcome,
      decision,
    );
  }
  const recs = (await runtime.store.listRecords()).filter(
    (r) =>
      r.slug === task.slug &&
      (r.seq <= record.seq ||
        (r.step === CLEANLINESS_STEP &&
          record.commit !== undefined &&
          r.commit === record.commit)),
  );
  const derived = derive([task], recs, { [task.flow]: flow }).tasks[task.slug];
  const settlerTurn =
    state.pendingSignal !== undefined &&
    step.id === stoppedTaskSettlerStep(flow).id;
  if (derived?.park !== undefined) {
    if (!settlerTurn)
      await writeDerivedPark(runtime, task, state, meta, derived);
  } else if (
    outcome !== undefined &&
    kind !== undefined &&
    decision?.kind === "end" &&
    decision.why === "already-done"
  ) {
    await writeAlreadyDone(runtime, task, state, meta, record, kind, outcome);
  }
  const settlerGateSkip = settlerTurn;
  const gated = settlerGateSkip
    ? {}
    : await settleGates(
        runtime,
        task,
        state,
        flow,
        meta,
        worktree,
        preexisting,
        prior,
        derived,
      );
  const base = fallback(results);
  return base.infra || base.cancelled ? base : gated;
}

/** Outcomes that leave a record of their own beyond the turn itself. */
async function settleTurnSideEffects(
  runtime: KernelRuntime,
  task: TaskFile,
  step: FlowStep,
  state: TaskState,
  flow: FlowDefinition,
  meta: TaskMeta,
  record: StepRecord,
  kind: OutputKind,
  outcome: NonNullable<StepRecord["outcome"]>,
  decision: Decision | undefined,
): Promise<void> {
  if (kind.upscope(outcome) !== undefined) {
    noteUpscopeRaise(runtime, task);
  }
  if (decision?.kind === "end") {
    await settleEndingConcern(
      runtime,
      task,
      state,
      meta,
      record,
      kind,
      outcome,
      decision,
    );
    return;
  }
  if (
    state.pendingSignal !== undefined &&
    step.id === stoppedTaskSettlerStep(flow).id
  ) {
    if (
      isLastStoppedTaskSettlerCall(flow, state.settlerCalls ?? 0) &&
      decision?.kind === "pass" &&
      outcome.concerns.some((c) => c.dismiss !== "immaterial")
    ) {
      await appendDebt(
        runtime.store,
        meta,
        outcome.concerns.filter((c) => c.dismiss !== "immaterial"),
        outcome.summary,
        "last-call settler concerns recorded as debt",
      );
    }
    return;
  }
  if (kind.review || kind.adjudicates) {
    await settleReviewDebt(runtime, step, state, meta, outcome, kind, decision);
  }
}

/** The evidence a stopping ending's concern cites: seam, branch and head. */
function endingEvidence(
  runtime: KernelRuntime,
  task: TaskFile,
  record: StepRecord,
  commit: string | undefined,
): string {
  const head = record.commit ?? commit;
  return [
    `seam ${task.slug}`,
    ...(task.nogit
      ? []
      : [`branch ${taskBranchNameIfKnown(runtime, task.slug) ?? "none"}`]),
    ...(head ? [`head ${head}`] : []),
  ].join("; ");
}

/** A stopping ending raises its concern once; the engine routes the park. */
async function settleEndingConcern(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  meta: TaskMeta,
  record: StepRecord,
  kind: OutputKind,
  outcome: StepRecord["outcome"],
  decision: Extract<Decision, { kind: "end" }>,
): Promise<void> {
  if (decision.why === "already-done") return;
  const concern = kind.endConcern(
    task.slug,
    outcome,
    endingEvidence(runtime, task, record, state.commit),
  );
  if (concern !== undefined) {
    await appendEndingConcern(runtime.store, meta, concern);
  }
}

/** Review and adjudicator last-call concerns become debt. */
async function settleReviewDebt(
  runtime: KernelRuntime,
  step: FlowStep,
  state: TaskState,
  meta: TaskMeta,
  outcome: NonNullable<StepRecord["outcome"]>,
  kind: OutputKind,
  decision: Decision | undefined,
): Promise<void> {
  const lastCall = isLastReviewCall(
    step,
    launchCounts(state.launches, step.id).changeRequests,
  );
  if (!(kind.adjudicates || lastCall) || decision?.kind !== "pass") return;
  const concerns = outcome.concerns.filter((c) => c.dismiss !== "immaterial");
  if (concerns.length === 0) return;
  await appendDebt(
    runtime.store,
    meta,
    concerns,
    outcome.summary,
    kind.adjudicates
      ? "adjudicated review concerns recorded as debt"
      : "last-call review concerns recorded as debt",
  );
}

/** The record the derived task wants for its park, written once by its turn. */
async function writeDerivedPark(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  meta: TaskMeta,
  derived: TaskState,
): Promise<void> {
  const cause = derived.park;
  if (cause === undefined) return;
  const commit = derived.parkEvidence?.commit ?? derived.commit ?? state.commit;
  const branch = task.nogit
    ? undefined
    : taskBranchNameIfKnown(runtime, task.slug);
  await appendPark(runtime.store, meta, cause, {
    ...derived.parkEvidence,
    ...(branch !== undefined ? { branch } : {}),
    ...(commit !== undefined ? { commit } : {}),
  });
}

/** An already-done ending finishes at once with its cause on the record. */
async function writeAlreadyDone(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  meta: TaskMeta,
  record: StepRecord,
  kind: OutputKind,
  outcome: NonNullable<StepRecord["outcome"]>,
): Promise<void> {
  const decision = kind.decide(outcome);
  if (decision?.kind !== "end" || decision.why !== "already-done") return;
  await appendFinish(
    runtime.store,
    runtime.repoPaths.map((p) => p.goalCheckout),
    { ...meta, cause: decisionCause(kind, outcome, decision) },
    task,
    record.commit ?? state.commit,
  );
  await reclaimTaskTree(runtime, task.slug);
}

/**
 * Gates run after a productive turn when the pure engine derived that the
 * task's next phase is checks: before an acceptance step, before landing, and
 * after a repair or QA edit. The prior records plus this turn are the whole
 * input, so the decision is the same one a restart makes.
 */
async function settleGates(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  flow: FlowDefinition,
  meta: TaskMeta,
  worktree: string,
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  derived: TaskState | undefined,
): Promise<TaskActionResult> {
  if (derived?.phase !== "checks" && derived?.gatesDue !== true) {
    return {};
  }
  if (
    derived?.phase === "finish" ||
    derived?.phase === "parked" ||
    derived?.phase === "held" ||
    derived?.phase === "done"
  ) {
    return {};
  }
  if (
    (derived.phase === stoppedTaskSettlerStep(flow).id &&
      derived.pendingSignal?.kind === "empty-diff") ||
    (derived.emptyFixStreak === 1 &&
      derived.phase !== "checks" &&
      derived.pendingSignal === undefined &&
      derived.mergeRepair !== true &&
      derived.park === undefined)
  ) {
    return {};
  }
  if (derived.pendingSignal !== undefined) {
    return {};
  }
  // Every check starts from a tree that includes the goal head, including the
  // gates a turn earns: a conflict hands the flow the one extra dev turn.
  if (await branchSyncDue(runtime, task)) {
    const synced = await syncTaskBranch(runtime, meta, { path: worktree });
    if (synced.kind === "conflict") {
      await recordSyncConflict(runtime, meta, synced.paths);
      return {};
    }
    if (synced.kind === "refused") {
      await recordSyncRefusal(runtime, meta, synced.detail);
      return {};
    }
    if (synced.kind === "setup-failed") {
      return recordSyncSetupFailure(runtime, meta, synced.detail);
    }
  }
  const gated = await runTaskGates(
    runtime,
    task,
    meta,
    worktree,
    preexisting,
    prior,
    taskLeasePriority(
      { ...state, started: true, phase: "checks" },
      runtime.configs.process.flows,
    ),
  );
  if (gated.infra) return { infra: gated.infra };
  if (gated.cancelled) return { cancelled: true };
  return {};
}

/**
 * An upscope is not a park: the delivered part continues through
 * gates/QA/review/merge, and the kernel records the remainder at landing.
 * A standalone task also rewrites the front class to bigger, which admits the
 * architect consult; a missing class or an already-bigger one has nothing to
 * rewrite.
 */
function noteUpscopeRaise(runtime: KernelRuntime, task: TaskFile): void {
  const cls = readFrontClass(runtime);
  if (cls === null || cls.class === "bigger") return;
  if (cls.slug === task.slug) escalateFrontClassToBigger(runtime);
}
