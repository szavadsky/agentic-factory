/**
 * The acceptance-step verdicts: how an approve advances, a `changes` hands off
 * to the adjudicator or the next fix round, and a reject parks.
 */
import { makeCause } from "./cause.js";
import { phaseAfter } from "./derive-task-facts.js";
import type {
  DeferredFix,
  ReduceContext,
  ReduceState,
} from "./derive-types.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import { qaReportOf } from "./qa.js";
import { countRejectStrikes, strikeScopeFor } from "./reject-strikes.js";
import {
  adjudicationDue,
  changeRequestBound,
  emptyLaunches,
  hasReviewFindings,
  isAcceptanceStep,
  isAdjudicatorStep,
  isValidateAdjudicator,
  isValidateReviewStep,
  isLastReviewCall,
  launchCounts,
  reviewRoundLimit,
  validateAuthorStep,
  validateRunForReview,
} from "./review.js";
import type { FlowStep, ReviewVerdict, StepRecord } from "./types.js";

/** A productive turn answers the flow: checks before acceptance, else the next step. */
export function applyAnswer(
  context: ReduceContext,
  state: ReduceState,
  idx: number,
  answeredReview: boolean,
  deferred: DeferredFix | null,
): void {
  state.replyOnlyFix = answeredReview;
  state.changesPending = false;
  state.stepIndex = idx + 1;
  const nextStep = context.steps[state.stepIndex];
  if (!nextStep || isAcceptanceStep(nextStep)) {
    state.pendingChecks = {
      nextIndex: state.stepIndex,
      mergeAfter: state.mergeFix,
      ...(deferred ? { emptyFix: deferred } : {}),
    };
    state.phase = "checks";
    return;
  }
  state.pendingChecks = null;
  state.phase = nextStep.id;
}

/** A QA accept advances; checks run before the next acceptance or the end. */
export function advanceAfterQa(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  idx: number,
): void {
  state.stepIndex = idx + 1;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.cleanlinessRevision = false;
  // The accepted cleanliness finding and its justification stay: QA accepting
  // the tree does not re-judge a red the author already answered, and the
  // reviewer must still see the reply that held it.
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
export function advancePastStep(
  context: ReduceContext,
  state: ReduceState,
  idx: number,
): void {
  state.stepIndex = idx + 1;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.cleanlinessRevision = false;
  state.cleanlinessJustified = false;
  state.mergeFix = false;
  state.changesPending = false;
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
  if (outcome?.upscope === "yes") {
    state.park = makeCause("upscope", outcome?.summary ?? "no summary");
    state.phase = "parked";
    return;
  }
  state.verdict = outcome?.verdict;
  if (
    state.verdict !== "approve" &&
    state.verdict !== "changes" &&
    state.verdict !== "reject"
  ) {
    state.park = makeCause(
      "invalid-outcome",
      `adjudicate turn delivered no review verdict: ${outcome?.summary ?? "no summary"}`,
    );
    state.phase = "parked";
    state.changesPending = false;
    state.pendingChecks = null;
    return;
  }
  const step = context.steps[idx];
  if (isValidateAdjudicator(step)) {
    applyValidateAdjudicator(context, state, rec, outcome, idx, step!);
    state.replyOnlyFix = false;
    return;
  }
  applyVerdict(context, state, rec, outcome, idx);
  state.replyOnlyFix = false;
}

// Single-strike until the reducer learns the bound: the shared count keeps
// settle and the reducer on one result when it lands.
function countReduceStrikes(context: ReduceContext, rec: StepRecord): number {
  return countRejectStrikes(context.owned, strikeScopeFor(rec, rec.seq));
}

/**
 * Validate-review adjudication: approve advances, reject parks, and `changes`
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
  const verdict = outcome?.verdict;
  state.validateHasFindings = false;
  if (verdict === "approve") {
    advancePastStep(context, state, idx);
    return;
  }
  if (verdict === "reject" && countReduceStrikes(context, rec) >= 1) {
    state.park = makeCause("review-rejected", outcome?.summary ?? "no summary");
    state.phase = "parked";
    return;
  }
  if (verdict === "changes") {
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

/** A review's verdict: approve advances, changes may hand off, reject parks. */
export function applyReview(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
  step: FlowStep,
): void {
  // Standalone escalation (and any review upscope answer): parks with the same
  // cause shape as a status upscope, whatever the verdict says.
  if (outcome?.upscope === "yes") {
    state.park = makeCause("upscope", outcome?.summary ?? "no summary");
    state.phase = "parked";
    return;
  }
  const validate = validateRunForReview(context.steps, idx);
  if (validate !== null) {
    applyValidateReview(context, state, rec, outcome, idx, validate);
    state.replyOnlyFix = false;
    return;
  }
  state.verdict = outcome?.verdict;
  applyVerdict(context, state, rec, outcome, idx, step);
  state.replyOnlyFix = false;
}

/**
 * One validate-run review: reject parks, every other verdict advances to the
 * next review. After the run's last review the kernel skips the adjudicator
 * when no review reported structured findings, else runs it once. Individual
 * verdicts never rewind and never touch the task verdict: the kernel acts
 * only on the adjudicator's outcome.
 */
function applyValidateReview(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
  validate: { run: number[]; adjudicator: number },
): void {
  if (outcome?.verdict === "reject" && countReduceStrikes(context, rec) >= 1) {
    state.park = makeCause("review-rejected", outcome?.summary ?? "no summary");
    state.phase = "parked";
    return;
  }
  if (hasReviewFindings(outcome)) state.validateHasFindings = true;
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
  state.cleanlinessRevision = false;
  state.cleanlinessJustified = false;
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
): void {
  const verdict: ReviewVerdict | undefined = outcome?.verdict;
  const summary = outcome?.summary ?? "no summary";
  if (verdict === "approve") {
    advancePastStep(context, state, idx);
  } else if (verdict === "changes") {
    const isLastReview =
      step !== undefined &&
      isLastReviewCall(
        step,
        launchCounts(state.launches, rec.step).changeRequests,
      );
    if (isLastReview) {
      // The outcome validator refuses this, so a delivered record is a
      // contract breach: the decider reads the request and decides ship, fix,
      // or park.
      raisePendingSignal(
        state,
        {
          kind: "invalid-outcome",
          evidence: `changes on the last review call: ${summary}`,
        },
        { kind: "past-step", index: idx },
      );
      state.changesPending = false;
      state.pendingChecks = null;
    } else {
      applyChanges(context, state, rec, idx);
    }
  } else if (verdict === "reject" && countReduceStrikes(context, rec) >= 1) {
    state.park = makeCause("review-rejected", summary);
    state.phase = "parked";
  } else if (step?.adjudicate !== undefined) {
    state.park = makeCause(
      "invalid-outcome",
      `adjudicate turn delivered no review verdict: ${summary}`,
    );
    state.phase = "parked";
    state.changesPending = false;
    state.pendingChecks = null;
  }
  // No `else` for a review: a done review always carries a verdict — outcome
  // repair fails the turn otherwise — so a missing verdict never reaches derive.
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
  state.cleanlinessRevision = false;
  state.cleanlinessJustified = false;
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
  state.stepIndex = 0;
  state.phase = context.firstStep;
}

export function startFixRound(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  state.validateHasFindings = false;
  state.round = rec.round + 1;
  state.stepIndex = 0;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.cleanlinessRevision = false;
  state.cleanlinessJustified = false;
  state.mergeFix = false;
  state.phase = context.firstStep;
  state.changesPending = true;
  state.pendingChecks = null;
  // A kernel step (decide) replays the whole flow, so it has no single fix source.
  state.fixSource = context.flowIndex.has(rec.step)
    ? { round: state.round, step: rec.step }
    : undefined;
}

function phaseAfterStep(context: ReduceContext, index: number) {
  return phaseAfter(context.flow, index, context.task.kind);
}

/**
 * The acceptance calls a step may run: its configured change requests plus the
 * last call, plus the calls a decider's `changes` bought for that step. When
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
  const spentRequests =
    (state.launches[step.id]?.changeRequests ?? 0) >=
    changeRequestBound(step) + grants;
  raisePendingSignal(
    state,
    {
      kind: spentRequests ? "change-requests-exhausted" : "round-limit",
      evidence: `after verdict "${state.verdict ?? "none"}" (${limit} call${limit === 1 ? "" : "s"})`,
    },
    { kind: "past-step", index },
  );
}

/** QA's verdict: upscope parks, accept advances, changes starts the next round, else park. */
export function applyQa(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  outcome: StepRecord["outcome"],
  idx: number,
): void {
  if (outcome?.upscope === "yes") {
    state.park = makeCause("upscope", outcome.summary ?? "no summary");
    state.phase = "parked";
    return;
  }
  const qa = qaReportOf(outcome);
  if (qa?.verdict === "changes") {
    applyQaChanges(context, state, rec, qa, idx);
    return;
  }
  if (qa?.verdict === "accept") {
    advanceAfterQa(context, state, rec, idx);
    return;
  }
  state.park = makeCause(
    "invalid-outcome",
    `qa turn delivered no qa verdict: ${outcome?.summary ?? "no summary"}`,
  );
  state.phase = "parked";
  state.changesPending = false;
  state.pendingChecks = null;
  state.replyOnlyFix = false;
}

function applyQaChanges(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  qa: { findings: readonly string[] },
  idx: number,
): void {
  if (
    isLastReviewCall(
      context.steps[context.flowIndex.get(rec.step)!]!,
      state.launches[rec.step]?.changeRequests ?? 0,
    )
  ) {
    // The outcome validator refuses this, so a delivered record is a contract
    // breach: the decider reads the request and decides ship, fix, or park.
    raisePendingSignal(
      state,
      {
        kind: "invalid-outcome",
        evidence: `qa changes on the last acceptance call: ${rec.outcome?.summary ?? "no summary"}`,
      },
      { kind: "past-step", index: idx },
    );
    state.changesPending = false;
    state.pendingChecks = null;
  } else if (qa.findings.length === 0) {
    state.park = makeCause(
      "invalid-outcome",
      `qa changes without findings: ${rec.outcome?.summary ?? "no summary"}`,
    );
    state.phase = "parked";
    state.changesPending = false;
    state.pendingChecks = null;
  } else {
    startFixRound(context, state, rec);
    state.verdict = "changes";
  }
  state.replyOnlyFix = false;
}
