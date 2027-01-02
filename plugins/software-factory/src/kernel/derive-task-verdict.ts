/**
 * The acceptance-step verdicts: how an approve advances, a `changes` hands off
 * to the adjudicator or the next fix round, and a reject parks at the bound or
 * starts the next fix round below it.
 */
import { phaseAfter } from "./derive-task-facts.js";
import { changeTargetStep } from "./flow-steps.js";
import { applyReject, startFixRound } from "./derive-task-reject.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import { gateAdjudicationDecision } from "./gate-adjudication.js";
import {
  type Decision,
  type OutputKind,
  taskOutputKindForStep,
} from "./output-kind.js";
import {
  adjudicationDue,
  emptyLaunches,
  isAcceptanceStep,
  isAdjudicatorStep,
  isLastReviewCall,
  isValidateAdjudicator,
  isValidateReviewStep,
  launchCounts,
  reviewRoundLimit,
  validateAuthorStep,
  validateRunForReview,
} from "./review.js";
import type { FlowStep, StepRecord } from "./types.js";

/** A productive turn answers the flow: checks before acceptance, else the next step. */
export function applyAnswer(
  context: ReduceContext,
  state: ReduceState,
  idx: number,
  answeredReview: boolean,
): void {
  state.replyOnlyFix = answeredReview;
  state.changesPending = false;
  state.stepIndex = idx + 1;
  const nextStep = context.steps[state.stepIndex];
  if (!nextStep || isAcceptanceStep(nextStep)) {
    state.pendingChecks = {
      nextIndex: state.stepIndex,
      mergeAfter: state.mergeFix,
    };
    state.phase = "checks";
    return;
  }
  state.pendingChecks = null;
  state.phase = nextStep.id;
}

/** A QA accept advances; checks run before the next acceptance or the end. */
function advanceAfterQa(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  idx: number,
): void {
  state.stepIndex = idx + 1;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.mergeFix = false;
  state.changesPending = false;
  // The checks before QA already judged this tree: do not spend a second run
  // before the reviewer reads the same content.
  const nextStep = context.steps[state.stepIndex];
  const checksNext = !nextStep || isAcceptanceStep(nextStep);
  const judged =
    checksNext && rec.tree !== undefined && rec.tree === state.lastChecksTree;
  state.pendingChecks =
    checksNext && !judged
      ? { nextIndex: state.stepIndex, mergeAfter: false }
      : null;
  state.phase =
    checksNext && !judged ? "checks" : phaseAfterStep(context, state.stepIndex);
}

/** A verdict's approve advances past the step without a checks run. */
function advancePastStep(
  context: ReduceContext,
  state: ReduceState,
  idx: number,
): void {
  state.stepIndex = idx + 1;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.mergeFix = false;
  state.changesPending = false;
  state.verdictCorrection = undefined;
  state.pendingChecks = null;
  state.phase = phaseAfter(context.flow, state.stepIndex, context.task.kind);
}

/** The adjudicator's re-judged review: approve advances, changes goes back. */
export function applyAdjudicator(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
): void {
  const step = context.steps[idx]!;
  const kind = taskOutputKindForStep(step);
  const decision = kind.decide(outcome);
  const breach = kind.signalEvidence(outcome);
  state.verdict = kind.verdictOf(outcome);
  if (breach !== undefined) {
    raisePendingSignal(
      state,
      { kind: "invalid-outcome", evidence: breach },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
    return;
  }
  if (decision === undefined || decision.kind === "end") {
    raisePendingSignal(
      state,
      {
        kind: "invalid-outcome",
        evidence: `adjudicate turn delivered no review verdict: ${outcome?.summary ?? "no summary"}`,
      },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
    return;
  }
  if (isValidateAdjudicator(step)) {
    applyValidateAdjudicator(context, state, rec, outcome, idx, step);
    state.replyOnlyFix = false;
    return;
  }
  applyVerdict(context, state, rec, outcome, idx, undefined, kind, decision);
  state.replyOnlyFix = false;
}

/**
 * Validate-review adjudication: approve advances, a below-bound reject
 * replays and an at-bound one parks, and `changes`
 * either rewinds the author (spending the author's bound, never a review
 * round) or proceeds when `iterateAuthor` is false or the bound is spent.
 * Once the bound is spent, surviving findings proceed as with
 * `iterateAuthor: false` — there is no extra signal.
 */
function applyValidateAdjudicator(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
  step: FlowStep,
): void {
  const decision = taskOutputKindForStep(step).decide(outcome);
  state.validateHasFindings = false;
  if (decision?.kind === "pass") {
    advancePastStep(context, state, idx);
    return;
  }
  if (decision?.kind === "changes" && decision.reject === true) {
    const author = validateAuthorStep(context.steps);
    applyReject(context, state, rec, author, outcome?.summary ?? "no summary");
    if (state.phase !== "parked" && author !== undefined) {
      const counts = state.launches[author.id] ?? emptyLaunches();
      counts.changeRequests += 1;
      state.launches[author.id] = counts;
    }
    return;
  }
  if (decision?.kind === "changes") {
    if (step.iterateAuthor !== true) {
      advancePastStep(context, state, idx);
      return;
    }
    const author = validateAuthorStep(context.steps);
    if (author !== undefined) {
      const counts = state.launches[author.id] ?? emptyLaunches();
      if (isLastReviewCall(author, counts.changeRequests)) {
        advancePastStep(context, state, idx);
        return;
      }
      state.launches[author.id] = counts;
      counts.changeRequests += 1;
    }
    startFixRound(context, state, rec);
    return;
  }
}

/** A review's verdict: approve advances, changes may hand off, reject parks at the bound or replays below it. */
export function applyReview(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
  step: FlowStep,
): void {
  const kind = taskOutputKindForStep(step);
  const validate = validateRunForReview(context.steps, idx);
  if (validate !== null) {
    applyValidateReview(context, state, outcome, idx, validate, kind);
    state.replyOnlyFix = false;
    return;
  }
  state.verdict = kind.verdictOf(outcome);
  applyVerdict(context, state, rec, outcome, idx, step, kind);
  state.replyOnlyFix = false;
}

/**
 * One validate-run review: every verdict advances to the next review, and a
 * reject counts as structured findings so the run reaches its adjudicator.
 * After the run's last review the kernel skips the adjudicator when no review
 * reported structured findings, else runs it once. Reviews never rewind and
 * never touch the task verdict: the kernel acts only on the adjudicator's
 * outcome.
 */
function applyValidateReview(
  context: ReduceContext,
  state: ReduceState,
  outcome: StepRecord["outcome"],
  idx: number,
  validate: { run: number[]; adjudicator: number },
  kind: OutputKind,
): void {
  const decision = kind.decide(outcome);
  if (
    (decision?.kind === "changes" && decision.reject === true) ||
    kind.hasFindings(outcome)
  ) {
    state.validateHasFindings = true;
  }
  const last = validate.run[validate.run.length - 1]!;
  if (idx !== last) {
    state.stepIndex = idx + 1;
    state.phase = context.steps[state.stepIndex]!.id;
    state.changesPending = false;
    state.pendingChecks = null;
    return;
  }
  if (!state.validateHasFindings) {
    state.validateHasFindings = false;
    advancePastStep(context, state, idx);
    return;
  }
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.mergeFix = false;
  state.pendingChecks = null;
  state.changesPending = true;
  state.stepIndex = idx;
  state.phase = context.steps[validate.adjudicator]!.id;
}

function applyVerdict(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
  step?: FlowStep,
  kind?: OutputKind,
  decision?: Decision,
): void {
  const output = kind ?? taskOutputKindForStep(step ?? context.steps[idx]);
  const resolved = decision ?? output.decide(outcome);
  const summary = outcome?.summary ?? "no summary";
  const lastCall =
    step !== undefined &&
    isLastReviewCall(
      step,
      launchCounts(state.launches, rec.step).changeRequests,
    );
  const breach = output.signalEvidence(outcome, { lastCall });
  if (breach !== undefined) {
    raisePendingSignal(
      state,
      { kind: "invalid-outcome", evidence: breach },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
    return;
  }
  if (resolved?.kind === "pass") {
    const judged = gateAdjudicationDecision(context.owned, rec);
    if (
      judged.hasRed &&
      judged.adjudications.length > 0 &&
      !(judged.coverage.covered && !judged.coverage.broken)
    ) {
      startFixRound(context, state, rec);
      return;
    }
    advancePastStep(context, state, idx);
    return;
  }
  if (resolved?.kind === "changes") {
    if (resolved.reject === true) {
      applyReject(context, state, rec, step ?? context.steps[idx], summary);
      return;
    }
    applyChanges(context, state, rec, idx);
    return;
  }
  if (output.adjudicates) {
    raisePendingSignal(
      state,
      {
        kind: "invalid-outcome",
        evidence: `adjudicate turn delivered no review verdict: ${summary}`,
      },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
  }
}

/** `changes`: the adjudicator re-judges it, or the implementer gets the next round. */
function applyChanges(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  idx: number,
): void {
  const adjudicator = context.steps[idx + 1];
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.mergeFix = false;
  state.pendingChecks = null;
  state.changesPending = true;
  if (
    adjudicator !== undefined &&
    isAdjudicatorStep(adjudicator) &&
    adjudicationDue(
      adjudicator,
      context.steps[idx]!,
      launchCounts(state.launches, rec.step).changeRequests + 1,
    )
  ) {
    // The findings are not handed to the implementer yet: the adjudicator
    // re-judges them in the same review cycle.
    state.stepIndex = idx;
    state.phase = adjudicator.id;
    return;
  }
  state.round = rec.round + 1;
  state.fixSource = { round: state.round, step: rec.step };
  const judge = context.steps[idx];
  const target = changeTargetStep(context.flow, judge);
  const targetIndex = target
    ? context.steps.findIndex((step) => step.id === target.id)
    : -1;
  state.stepIndex = Math.max(targetIndex, 0);
  state.phase = context.steps[state.stepIndex]?.id ?? context.firstStep;
}

function phaseAfterStep(context: ReduceContext, index: number) {
  return phaseAfter(context.flow, index, context.task.kind);
}

/**
 * The acceptance calls a step may run: its configured change requests plus the
 * last call, plus the calls a settler's `changes` bought for that step. When
 * the flow settles on an acceptance step past that bound, the signal replaces
 * the kernel's park: the round limit is a mechanical fact, never the decision.
 * The count is the step's own, so one agent's spend never stops another, and a
 * `changes` verdict pays for the call it sends back, so the step it returns to
 * judges the tree that request bought before the limit reads as spent.
 */
export function raiseBudgetSignal(
  context: ReduceContext,
  state: ReduceState,
): void {
  if (state.terminal || state.park || state.pendingSignal) return;
  const index = context.flowIndex.get(state.phase);
  if (index === undefined) return;
  const step = context.steps[index]!;
  if (!isAcceptanceStep(step)) return;
  // Validate reviews never own a round budget: findings merge in the
  // adjudicator and only the author's bound spends.
  if (isValidateReviewStep(context.steps, step.id)) return;
  if (state.verdict === "changes") return;
  const grants = state.roundGrants[step.id] ?? 0;
  const limit = reviewRoundLimit(step) + grants;
  if ((state.calls[step.id] ?? 0) < limit) return;
  raisePendingSignal(
    state,
    {
      kind: "change-requests-exhausted",
      evidence: `after verdict "${state.verdict ?? "none"}" (${limit} call${limit === 1 ? "" : "s"})`,
    },
    { kind: "past-step", index },
  );
}

/** QA's verdict: accept advances, changes starts the next round, else park. */
export function applyQa(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
): void {
  const step = context.steps[idx]!;
  const kind = taskOutputKindForStep(step);
  const decision = kind.decide(outcome);
  const lastCall = isLastReviewCall(
    step,
    launchCounts(state.launches, rec.step).changeRequests,
  );
  const breach = kind.signalEvidence(outcome, { lastCall });
  if (breach !== undefined) {
    raisePendingSignal(
      state,
      { kind: "invalid-outcome", evidence: breach },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
    state.replyOnlyFix = false;
    return;
  }
  if (decision?.kind === "pass") {
    advanceAfterQa(context, state, rec, idx);
    return;
  }
  if (decision?.kind === "changes") {
    startFixRound(context, state, rec, step);
    state.verdict = "changes";
    state.replyOnlyFix = false;
    return;
  }
  raisePendingSignal(
    state,
    {
      kind: "invalid-outcome",
      evidence: `qa turn delivered no qa verdict: ${outcome?.summary ?? "no summary"}`,
    },
    { kind: "past-step", index: idx },
  );
  state.changesPending = false;
  state.pendingChecks = null;
  state.replyOnlyFix = false;
}
