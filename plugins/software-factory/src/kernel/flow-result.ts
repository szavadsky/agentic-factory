/**
 * What a finished turn means for its task: infra/cancelled stops, the step
 * kind's contract (QA, review, adjudicator), the park routes, and the gates a
 * productive turn earns. `handleStepResult` is the composition.
 */
import { makeCause } from "./cause.js";
import { reduceTask } from "./derive-task.js";
import {
  checksDue,
  escalateFrontClassToBigger,
  readFrontClass,
} from "./flow-context.js";
import { settleStoppingEnding } from "./flow-ending.js";
import { redGateCause, runTaskGates } from "./flow-gates.js";
import { taskMeta } from "./flow-meta.js";
import type { TaskActionResult } from "./flow-state.js";
import {
  branchSyncDue,
  recordSyncConflict,
  recordSyncRefusal,
  recordSyncSetupFailure,
  syncTaskBranch,
} from "./flow-sync.js";
import type { TaskMeta } from "./flow-types.js";
import { taskLeasePriority } from "./next.js";
import {
  type Decision,
  type OutputKind,
  outcomeDecisionLabel,
  taskOutputKindForStep,
} from "./output-kind.js";
import {
  isLastStoppedTaskSettlerCall,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import { appendDebt, appendPark } from "./record.js";
import { isLastReviewCall, launchCounts } from "./review.js";
import type {
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  ParkEvidence,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";
import { taskBranchNameIfKnown } from "./worktree.js";

/** The last green task-checks tree before this turn, the baseline QA may already have judged. */
function lastGreenChecksTree(
  records: readonly StepRecord[],
  slug: string,
): string | undefined {
  return records
    .filter(
      (record) =>
        record.slug === slug &&
        record.step === "checks" &&
        record.endedAt &&
        record.ok === true &&
        record.tree !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1)?.tree;
}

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

function parkEvidence(
  runtime: KernelRuntime,
  task: TaskFile,
  record: StepRecord,
  verdict?: string,
  commit?: string,
): ParkEvidence {
  const branch = task.nogit
    ? undefined
    : taskBranchNameIfKnown(runtime, task.slug);
  const effectiveCommit = commit ?? record.commit;
  return {
    step: record.step,
    seq: record.seq,
    ...(verdict ? { verdict } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(effectiveCommit ? { commit: effectiveCommit } : {}),
  };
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
 * A valid outcome is kept even when the turn stopped on infra or was
 * cancelled: the record still carries the outcome and derive advances on it.
 * Only a turn with no outcome is a pure infra/cancelled stop.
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
  const meta = taskMeta(task, state, iteration);
  const results = stopResults(stop);
  if (results.infra && !outcome) return results.infra;
  if (results.cancelled && !outcome) return results.cancelled;
  if (stop?.kind === "truncated") return {};
  if (stop?.kind === "refusal") {
    await appendPark(
      runtime.store,
      meta,
      makeCause("refused", stop.details ?? "no details"),
      parkEvidence(runtime, task, record, "refused", state.commit),
    );
    return fallback(results);
  }
  if (
    await settleOutcome(
      runtime,
      task,
      step,
      flow,
      state,
      meta,
      outcome,
      prior,
      record,
    )
  )
    return fallback(results);
  const gated = await settleGates(
    runtime,
    task,
    step,
    flow,
    state,
    meta,
    worktree,
    preexisting,
    prior,
    record,
    outcome,
  );
  const base = fallback(results);
  return base.infra || base.cancelled ? base : gated;
}

/** Review and adjudicator settlement: reject at the bound parks, approved concerns become debt. */
async function settleReviewOutcome(
  runtime: KernelRuntime,
  task: TaskFile,
  step: FlowStep,
  flow: FlowDefinition,
  state: TaskState,
  meta: TaskMeta,
  outcome: StepRecord["outcome"],
  prior: readonly StepRecord[],
  record: StepRecord,
  kind: OutputKind,
  decision: Decision | undefined,
): Promise<void> {
  const lastCall = isLastReviewCall(
    step,
    launchCounts(state.launches, step.id).changeRequests,
  );
  if (
    decision?.kind === "changes" &&
    decision.reject === true &&
    rejectParked(task, flow, prior, record)
  ) {
    await appendPark(
      runtime.store,
      meta,
      makeCause("change-requests-exhausted", outcome?.summary ?? "no summary"),
      parkEvidence(runtime, task, record, "reject", state.commit),
    );
    return;
  }
  if (
    !(kind.adjudicates || lastCall) ||
    decision?.kind !== "pass" ||
    outcome === undefined
  ) {
    return;
  }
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

/** True when the step kind settled the record itself (ending, park, debt, or a waited verdict). */
async function settleOutcome(
  runtime: KernelRuntime,
  task: TaskFile,
  step: FlowStep,
  flow: FlowDefinition,
  state: TaskState,
  meta: TaskMeta,
  outcome: StepRecord["outcome"],
  prior: readonly StepRecord[],
  record: StepRecord,
): Promise<boolean> {
  const kind = stepOutputKind(step, flow, state);
  const decision = kind.decide(outcome);
  if (kind.upscope(outcome) !== undefined) {
    noteUpscopeRaise(runtime, task);
  }
  if (decision?.kind === "end") {
    await settleStoppingEnding(
      runtime,
      task,
      state,
      meta,
      record,
      kind,
      decision,
      outcome,
      parkEvidence(
        runtime,
        task,
        record,
        decision.why,
        record.commit ?? state.commit,
      ),
    );
    return true;
  }
  // The settler turn's verdict is read by derive against its signal, never
  // parked or debited here — but an approve on the last call still leaves its
  // material concerns as debt.
  if (
    state.pendingSignal !== undefined &&
    step.id === stoppedTaskSettlerStep(flow).id
  ) {
    if (
      isLastStoppedTaskSettlerCall(flow, state.settlerCalls ?? 0) &&
      decision?.kind === "pass" &&
      outcome !== undefined &&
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
    return false;
  }
  if (kind.qa) return decision?.kind !== "pass";
  if (kind.review || kind.adjudicates) {
    await settleReviewOutcome(
      runtime,
      task,
      step,
      flow,
      state,
      meta,
      outcome,
      prior,
      record,
      kind,
      decision,
    );
    return true;
  }
  return false;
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

// The reducer owns the bound decision: a reject parks exactly when the
// reduced task reports the change-requests-exhausted park for this turn's record.
function rejectParked(
  task: TaskFile,
  flow: FlowDefinition,
  prior: readonly StepRecord[],
  record: StepRecord,
): boolean {
  const recs = [...prior.filter((r) => r.slug === task.slug), record];
  return (
    reduceTask(task, recs, flow).park?.kind === "change-requests-exhausted"
  );
}

/**
 * Whether the reducer's empty-fix debounce owns this turn's outcome: the
 * first consecutive zero-edit stays on its fix turn and the second fails
 * with the empty-diff signal, so neither dispatches gates here. The
 * reminder branch requires the streak, so an edited DAG fix landing on
 * the next ready step still gates.
 */
function skipGatesForEmptyFix(
  task: TaskFile,
  flow: FlowDefinition,
  prior: readonly StepRecord[],
  record: StepRecord,
): boolean {
  const recs = [...prior.filter((r) => r.slug === task.slug), record];
  const reduction = reduceTask(task, recs, flow);
  if (
    reduction.phase === stoppedTaskSettlerStep(flow).id &&
    reduction.pendingSignal?.kind === "empty-diff"
  )
    return true;
  return (
    reduction.emptyFixStreak === 1 &&
    reduction.phase !== "checks" &&
    !reduction.pendingSignal &&
    !reduction.park
  );
}

/** Gates run after a productive turn; QA may already have judged the same tree. */
async function settleGates(
  runtime: KernelRuntime,
  task: TaskFile,
  step: FlowStep,
  flow: FlowDefinition,
  state: TaskState,
  meta: TaskMeta,
  worktree: string,
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  record: StepRecord,
  outcome: StepRecord["outcome"],
): Promise<TaskActionResult> {
  if (
    state.pendingSignal !== undefined &&
    step.id === stoppedTaskSettlerStep(flow).id
  )
    return {};
  if (!checksDue(flow, step.id)) return {};
  if (skipGatesForEmptyFix(task, flow, prior, record)) return {};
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
  // QA may accept the very tree the preceding checks judged. Its own edits
  // change the tree, so they still gate before the reviewer reads them.
  const kind = stepOutputKind(step, flow, state);
  const decision = kind.decide(outcome);
  const qaJudgedTree =
    kind.qa &&
    decision?.kind === "pass" &&
    record.tree !== undefined &&
    record.tree === lastGreenChecksTree(prior, task.slug);
  if (qaJudgedTree) return {};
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
  if (state.resolving === true) {
    // One resolve, then the checks own the verdict: a resolution that breaks a
    // gate parks instead of spending a blind fix loop on a branch already
    // passed review.
    const red = redGateCause(gated.checks, preexisting);
    if (red)
      await appendPark(
        runtime.store,
        meta,
        red,
        parkEvidence(
          runtime,
          task,
          record,
          outcomeDecisionLabel(outcome),
          record.commit,
        ),
      );
  }
  return {};
}
