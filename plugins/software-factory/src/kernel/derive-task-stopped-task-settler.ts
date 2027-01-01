/**
 * The kernel-raised stopped-task settler turn: it answers the mechanical
 * signal the flow stopped on. Its outcome resumes the flow (approve), grants
 * the next fix budget (changes) or parks with the settler's cause (reject).
 */
import { makeCause } from "./cause.js";
import { repairStart } from "./flow-steps.js";
import { advancePendingChecks } from "./derive-task-gates.js";
import { startFixRound } from "./derive-task-reject.js";
import { clearEmptyFixStreak, setPark } from "./derive-task-state.js";
import { applyAnswer } from "./derive-task-verdict.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import { gateAdjudicationDecision } from "./gate-adjudication.js";
import {
  decisionCause,
  type OutputKind,
  taskOutputKindForStep,
} from "./output-kind.js";
import {
  isLastStoppedTaskSettlerCall,
  isSyncRefusedEvidence,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import type { StepRecord } from "./types.js";

/**
 * A refused stop or a stopping task ending / legacy blocked/failed status ends
 * the flow at once. `already-done` advances straight to `finish` (closing as
 * done and starting dependents with no concern); `blocked`, `moot`, and
 * `do-not-integrate` park so only dependents wait until decided. An
 * `integrate` ending (with or without `upscope`) continues through the flow.
 */
export function checkTerminalStatus(
  state: ReduceState,
  rec: StepRecord,
  kind: OutputKind,
): boolean {
  if (rec.stop?.kind === "refusal") {
    setPark(state, rec, makeCause("refused", rec.stop.details ?? "no details"));
    return true;
  }
  const decision = kind.decide(rec.outcome);
  if (decision?.kind !== "end") return false;
  if (decision.why === "already-done") {
    state.gateFix = false;
    state.gateLastCall = false;
    state.mergeFix = false;
    state.changesPending = false;
    state.pendingChecks = null;
    state.pendingSignal = null;
    state.signalResume = null;
    clearEmptyFixStreak(state);
    state.phase = "finish";
    state.endedByAgent = true;
    return true;
  }
  setPark(state, rec, decisionCause(kind, rec.outcome, decision));
  return true;
}

function approvalClearsGateRed(
  context: ReduceContext,
  rec: StepRecord,
  signal: NonNullable<ReduceState["pendingSignal"]>,
): boolean {
  if (signal.kind !== "gates") return true;
  const judged = gateAdjudicationDecision(context.owned, rec);
  return !(
    judged.hasRed &&
    judged.adjudications.length > 0 &&
    !(judged.coverage.covered && !judged.coverage.broken)
  );
}

function applySettlerApprove(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  signal: NonNullable<ReduceState["pendingSignal"]>,
  resume: ReduceState["signalResume"],
  syncRefused: boolean,
): void {
  if (!approvalClearsGateRed(context, rec, signal)) {
    if (syncRefused) state.syncRetry = true;
    grantGateFix(context, state, resume);
    return;
  }
  if (syncRefused) state.syncRetry = true;
  approveSignal(context, state, resume);
}

function applySettlerChanges(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  signal: NonNullable<ReduceState["pendingSignal"]>,
  resume: ReduceState["signalResume"],
  syncRefused: boolean,
): void {
  if (syncRefused) state.syncRetry = true;
  if (signal.kind === "gates") {
    grantGateFix(context, state, resume);
    return;
  }
  grantFixRound(context, state, rec, resume);
}

/**
 * The stopped-task settler turn answers the signal through its outcome: an
 * approve resumes where the signal stopped (the kept work or red gates are
 * sufficient), a changes grants the next fix round or gate-fix budget, a
 * reject parks, and a stopping ending or blocked/failed status ends the flow
 * immediately. A settler turn that settled nothing parks the signal so the PM
 * stall turn decides it; it never redispatches the same signal.
 */
export function applyStoppedTaskSettlerTurn(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const signal = state.pendingSignal;
  const syncRefused = isSyncRefusedEvidence(signal?.evidence);
  const resume = state.signalResume;
  const lastCall = isLastStoppedTaskSettlerCall(
    context.flow,
    state.settlerCalls,
  );
  state.settlerCalls += 1;
  state.pendingSignal = null;
  state.signalResume = null;
  if (!signal) return;
  state.round = Math.max(state.round, rec.round);
  state.commit = rec.commit ?? state.commit;
  const kind = taskOutputKindForStep(
    stoppedTaskSettlerStep(context.flow),
    undefined,
    { role: "settler" },
  );
  if (checkTerminalStatus(state, rec, kind)) return;
  const outcome = rec.outcome;
  if (!kind.hasAnswer(outcome)) {
    setPark(
      state,
      rec,
      makeCause(
        signal.kind,
        `${signal.evidence}; the settler settled no outcome`,
      ),
    );
    return;
  }
  const breach = kind.signalEvidence(outcome, { lastCall });
  if (breach !== undefined) {
    setPark(state, rec, makeCause("invalid-outcome", breach));
    return;
  }
  const decision = kind.decide(outcome);
  if (decision?.kind === "pass") {
    applySettlerApprove(context, state, rec, signal, resume, syncRefused);
    return;
  }
  if (decision?.kind === "changes") {
    if (decision.reject === true) {
      // One shot: the settler is the last-resort verdict on a mechanical
      // signal, no deeper budget can govern it, budgeting it would recurse.
      setPark(
        state,
        rec,
        makeCause(
          signal.kind,
          `${signal.evidence}; the settler rejected: ${outcome?.summary ?? "no summary"}`,
        ),
      );
      return;
    }
    applySettlerChanges(context, state, rec, signal, resume, syncRefused);
    return;
  }
  setPark(
    state,
    rec,
    makeCause(
      "invalid-outcome",
      `settler turn delivered no review verdict: ${outcome?.summary ?? "no summary"}`,
    ),
  );
}

/** Approval resumes the flow from the point the signal stopped. */
function approveSignal(
  context: ReduceContext,
  state: ReduceState,
  resume: ReduceState["signalResume"],
): void {
  if (resume?.kind === "checks") {
    advancePendingChecks(context, state, resume.pending);
    return;
  }
  if (resume?.kind === "retry-step") {
    state.stepIndex = context.flowIndex.get(resume.step) ?? state.stepIndex;
    state.phase = resume.step;
    // A checks crash stopped its pending gate: keep it so the rerun's verdict
    // settles. Any other retry drops a deferred empty-fix check so the step,
    // not the gate, runs next.
    if (resume.step !== "checks") state.pendingChecks = null;
    return;
  }
  if (resume?.kind === "merge" || resume?.kind === "finish") {
    // The red was the landing's, not the branch's: "merge" retries the
    // landing; "finish" runs the finish action so the task ends with its
    // report and no merge.
    state.gateFix = false;
    state.gateLastCall = false;
    state.mergeFix = false;
    state.changesPending = false;
    state.verdictCorrection = undefined;
    state.pendingChecks = null;
    state.phase = resume.kind;
    return;
  }
  // The approval is the answer to the round the signal stopped: the acceptance
  // round after it judges the same tree by design.
  if (resume?.kind === "past-step") state.verdictCorrection = undefined;
  applyAnswer(
    context,
    state,
    resume?.kind === "past-step" ? resume.index : state.stepIndex,
    true,
  );
}

/** A settler `changes` grants a fresh gate-fix budget for the named red. */
function grantGateFix(
  context: ReduceContext,
  state: ReduceState,
  resume: ReduceState["signalResume"],
): void {
  // The grant is the first fix call of the fresh budget, as the first red's
  // automatic fix used to be: count it so the flow's bound holds.
  state.gateFixCount = 1;
  clearEmptyFixStreak(state);
  state.gateFix = true;
  state.gateLastCall = false;
  state.mergeFix = resume?.kind === "merge";
  state.changesPending = false;
  state.pendingChecks = null;
  const start = repairStart(context.flow);
  state.stepIndex = start.index;
  state.phase = start.phase ?? context.firstStep;
}

/**
 * A non-gate `changes` buys the stopped step one more call and starts the next
 * fix round; the call that round pays for is the step's last call, so it ships
 * or parks on its own outcome.
 */
function grantFixRound(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  resume: ReduceState["signalResume"],
): void {
  if (resume?.kind === "past-step") {
    const granted = context.steps[resume.index];
    if (granted !== undefined)
      state.roundGrants[granted.id] = (state.roundGrants[granted.id] ?? 0) + 1;
  }
  state.verdict = "changes";
  const judge =
    resume?.kind === "past-step" ? context.steps[resume.index] : undefined;
  startFixRound(context, state, rec, judge);
}
