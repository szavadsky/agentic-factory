/**
 * Reject handling: a reject parks on the change-request bound, at the last
 * call; before the last call it spends like `changes` and starts a fix round.
 */
import { makeCause } from "./cause.js";
import { clearEmptyFixStreak, setPark } from "./derive-task-state.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import { changeTargetStep } from "./flow-steps.js";
import { isLastReviewCall, launchCounts } from "./review.js";
import type { FlowStep, StepRecord } from "./types.js";

export function startFixRound(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  judge?: FlowStep,
): void {
  state.validateHasFindings = false;
  state.round = rec.round + 1;
  const target = changeTargetStep(context.flow, judge);
  const index = target
    ? context.steps.findIndex((step) => step.id === target.id)
    : -1;
  state.stepIndex = Math.max(index, 0);
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.mergeFix = false;
  state.verdictCorrection = undefined;
  state.phase = context.steps[state.stepIndex]?.id ?? context.firstStep;
  state.changesPending = true;
  state.pendingChecks = null;
  // A kernel step (stopped-task settler) replays the whole flow, so it has no single fix source.
  state.fixSource = context.flowIndex.has(rec.step)
    ? { round: state.round, step: rec.step }
    : undefined;
}

/**
 * A reject verdict: parks `change-requests-exhausted` at the change-request bound, on
 * the last call. Before the last call it spends like `changes` and starts the
 * next fix round. A reject without a rejecting step parks: it has no bound to
 * count against.
 */
export function applyReject(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  step: FlowStep | undefined,
  summary: string,
): void {
  if (
    step === undefined ||
    isLastReviewCall(step, launchCounts(state.launches, step.id).changeRequests)
  ) {
    setPark(state, rec, makeCause("change-requests-exhausted", summary));
    return;
  }
  state.verdict = "changes";
  startFixRound(context, state, rec, step);
}
