/** What a step's Decision does: review, QA, adjudication and the stuck step. */
import { changeTargetStep, redStep } from "../flow-steps.js";
import { gateAdjudicationDecision } from "../gate-adjudication.js";
import {
  type Decision,
  decisionCause,
  type OutputKind,
} from "../output-kind.js";
import {
  adjudicationDue,
  isAcceptanceStep,
  isAdjudicatorStep,
  isLastReviewCall,
  isValidateAdjudicator,
  validateAuthorStep,
  validateRunForReview,
} from "../review.js";
import { makeCause } from "../cause.js";
import type { FlowStep, StepRecord } from "../types.js";
import {
  advancePast,
  answer,
  clearRepair,
  goTo,
  parkWith,
  raiseAt,
  reject,
  spendChange,
  startRound,
} from "./engine-moves.js";
import type { Flow, FlowState } from "./engine-types.js";
import { recordOutputKind } from "./record-kind.js";

/** An ending closes or parks the task; false leaves the turn to its step. */
export function ending(
  state: FlowState,
  record: StepRecord,
  kind: OutputKind,
): boolean {
  if (record.stop?.kind === "refusal") {
    parkWith(
      state,
      record,
      makeCause("refused", record.stop.details ?? "no details"),
    );
    return true;
  }
  const decision = kind.decide(record.outcome);
  if (decision?.kind !== "end") return false;
  if (decision.why === "already-done") {
    clearRepair(state);
    state.mergeRepair = false;
    state.changesPending = false;
    state.pending = null;
    state.signal = null;
    state.phase = "finish";
    state.ended = true;
    state.finishCause = decisionCause(kind, record.outcome, decision);
    return true;
  }
  parkWith(state, record, decisionCause(kind, record.outcome, decision));
  return true;
}

/**
 * A step that is not the reviewer only proposes to stop as blocked or not to
 * integrate: the reviewer agrees or asks for changes.
 */
export function propose(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  kind: OutputKind,
): boolean {
  if (kind.review || record.stop?.kind === "refusal") return false;
  const decision = kind.decide(record.outcome);
  if (
    decision?.kind !== "end" ||
    (decision.why !== "blocked" && decision.why !== "do-not-integrate")
  )
    return false;
  const reviewer = flow.steps.findIndex((step) => step.review === true);
  if (reviewer < 0 || flow.steps[reviewer]!.id === record.step) return false;
  state.proposed = {
    record,
    cause: decisionCause(kind, record.outcome, decision),
  };
  if (!flow.definition.dag) {
    state.stepIndex = reviewer;
    state.phase = flow.steps[reviewer]!.id;
  }
  state.pending = null;
  state.changesPending = false;
  clearRepair(state);
  return true;
}

/** A listed step's decision. */
export function routeDecision(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  answeredReview: boolean,
) {
  const step = flow.steps[index]!;
  const kind = recordOutputKind(flow, record);
  // An approval never clears a red gate: the repair and its checks stay owed.
  if (
    state.gateFix &&
    (kind.review || kind.qa) &&
    step.id !== redStep(flow.definition)?.id &&
    kind.decide(record.outcome)?.kind === "pass"
  )
    return;
  if (kind.qa) qa(flow, state, record, index, kind);
  else if (kind.adjudicates) adjudication(flow, state, record, index, kind);
  else if (kind.review) review(flow, state, record, index, step, kind);
  else answer(flow, state, index, answeredReview);
}

function invalid(
  flow: Flow,
  state: FlowState,
  index: number,
  evidence: string,
) {
  raiseAt(flow, state, { kind: "invalid-outcome", evidence }, index);
  state.changesPending = false;
  state.pending = null;
}

function qa(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  kind: OutputKind,
) {
  const step = flow.steps[index]!;
  const breach = kind.signalEvidence(record.outcome, {
    lastCall: isLastReviewCall(
      step,
      state.launches[record.step]?.changeRequests ?? 0,
    ),
  });
  const decision = kind.decide(record.outcome);
  if (breach !== undefined) {
    state.replyOnly = false;
    invalid(flow, state, index, breach);
  } else if (decision?.kind === "pass")
    acceptedByQa(flow, state, record, index);
  else if (decision?.kind === "changes") {
    state.replyOnly = false;
    startRound(flow, state, record, step);
    state.verdict = "changes";
  } else {
    state.replyOnly = false;
    invalid(
      flow,
      state,
      index,
      `qa turn delivered no qa verdict: ${record.outcome?.summary ?? "no summary"}`,
    );
  }
}

/** QA accepted: gate before the next acceptance unless this tree already passed. */
function acceptedByQa(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
) {
  clearRepair(state);
  state.mergeRepair = false;
  state.changesPending = false;
  const next = flow.steps[index + 1];
  if (
    (!next || isAcceptanceStep(next)) &&
    (record.tree === undefined || record.tree !== state.checkedTree)
  ) {
    state.stepIndex = index + 1;
    state.pending = { nextIndex: index + 1, mergeAfter: false };
    state.phase = "checks";
    return;
  }
  state.pending = null;
  goTo(flow, state, index + 1);
}

function adjudication(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  kind: OutputKind,
) {
  const step = flow.steps[index]!;
  const decision = kind.decide(record.outcome);
  const breach = kind.signalEvidence(record.outcome);
  state.verdict = kind.verdictOf(record.outcome);
  if (breach !== undefined) return invalid(flow, state, index, breach);
  if (decision === undefined || decision.kind === "end")
    return invalid(
      flow,
      state,
      index,
      `adjudicate turn delivered no review verdict: ${record.outcome?.summary ?? "no summary"}`,
    );
  if (isValidateAdjudicator(step))
    validateAdjudication(flow, state, record, index, step, decision);
  else verdict(flow, state, record, index, kind, decision);
  state.replyOnly = false;
}

/**
 * Several reviews merged into one judgement: `changes` rewinds the author on
 * the author's own bound, never on a review round.
 */
function validateAdjudication(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  step: FlowStep,
  decision: Decision,
) {
  state.findings = false;
  if (decision.kind === "pass") return advancePast(flow, state, index);
  if (decision.kind !== "changes") return;
  const author = validateAuthorStep(flow.steps);
  if (decision.reject === true) {
    reject(flow, state, record, author);
    if (state.phase !== "parked" && author) spendChange(state, author.id);
    return;
  }
  if (step.iterateAuthor !== true) return advancePast(flow, state, index);
  if (author) {
    if (
      isLastReviewCall(author, state.launches[author.id]?.changeRequests ?? 0)
    )
      return advancePast(flow, state, index);
    spendChange(state, author.id);
  }
  startRound(flow, state, record);
}

/** A review's verdict, or one report of a validate run. */
export function review(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  step: FlowStep,
  kind: OutputKind,
) {
  const validate = validateRunForReview(flow.steps, index);
  if (validate) {
    validateReview(flow, state, record, index, validate, kind);
  } else {
    state.verdict = kind.verdictOf(record.outcome);
    verdict(
      flow,
      state,
      record,
      index,
      kind,
      kind.decide(record.outcome),
      step,
    );
  }
  state.replyOnly = false;
}

/** One of several reviews: it only reports; the adjudicator after them acts. */
function validateReview(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  validate: { run: number[]; adjudicator: number },
  kind: OutputKind,
) {
  const decision = kind.decide(record.outcome);
  if (
    (decision?.kind === "changes" && decision.reject === true) ||
    kind.hasFindings(record.outcome)
  )
    state.findings = true;
  if (index !== validate.run.at(-1)) {
    state.stepIndex = index + 1;
    state.phase = flow.steps[index + 1]!.id;
    state.changesPending = false;
    state.pending = null;
    return;
  }
  if (!state.findings) return advancePast(flow, state, index);
  clearRepair(state);
  state.mergeRepair = false;
  state.pending = null;
  state.changesPending = true;
  state.stepIndex = index;
  state.phase = flow.steps[validate.adjudicator]!.id;
}

function verdict(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
  kind: OutputKind,
  decision: Decision | undefined,
  step?: FlowStep,
) {
  const breach = kind.signalEvidence(record.outcome, {
    lastCall:
      step !== undefined &&
      isLastReviewCall(step, state.launches[record.step]?.changeRequests ?? 0),
  });
  if (breach !== undefined) return invalid(flow, state, index, breach);
  if (decision?.kind === "pass") {
    if (state.proposed && kind.review)
      return parkWith(state, state.proposed.record, state.proposed.cause);
    const judged = gateAdjudicationDecision(state.gateRecords, record);
    if (
      judged.hasRed &&
      judged.adjudications.length > 0 &&
      !(judged.coverage.covered && !judged.coverage.broken)
    )
      return startRound(flow, state, record);
    return advancePast(flow, state, index);
  }
  if (decision?.kind === "changes") {
    state.proposed = undefined;
    if (decision.reject === true)
      return reject(flow, state, record, step ?? flow.steps[index]);
    return requestChanges(flow, state, record, index);
  }
  if (kind.adjudicates)
    invalid(
      flow,
      state,
      index,
      `adjudicate turn delivered no review verdict: ${record.outcome?.summary ?? "no summary"}`,
    );
}

/** The adjudicator re-judges a review's findings when due; else a new round. */
function requestChanges(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  index: number,
) {
  const judge = flow.steps[index]!;
  const next = flow.steps[index + 1];
  clearRepair(state);
  state.mergeRepair = false;
  state.pending = null;
  state.changesPending = true;
  if (
    next !== undefined &&
    isAdjudicatorStep(next) &&
    adjudicationDue(
      next,
      judge,
      (state.launches[record.step]?.changeRequests ?? 0) + 1,
    )
  ) {
    state.stepIndex = index;
    state.phase = next.id;
    return;
  }
  state.round = record.round + 1;
  state.fixSource = { round: state.round, step: record.step };
  const target = changeTargetStep(flow.definition, judge);
  state.stepIndex = Math.max((target && flow.index.get(target.id)) ?? 0, 0);
  state.phase = flow.steps[state.stepIndex]?.id ?? flow.steps[0]?.id ?? "done";
}
