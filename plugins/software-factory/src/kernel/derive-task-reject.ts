/**
 * Reject handling: the strike-bound park-or-replay decision and the fix-round
 * start below-bound rejects share with `changes`, QA and decide grants.
 */
import { makeCause } from "./cause.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import { clearEmptyFixStreak } from "./derive-task-state.js";
import {
  countRejectStrikes,
  shouldParkOnReject,
  strikeScopeFor,
} from "./reject-strikes.js";
import type { FlowStep, StepRecord } from "./types.js";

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

// Whether this reject ends the task: strikes share settle's scope — the owned
// window through this record — so the two windows count the same result.
function parksOnReject(
  context: ReduceContext,
  rec: StepRecord,
  step: FlowStep,
): boolean {
  return shouldParkOnReject(
    countRejectStrikes(context.owned, strikeScopeFor(rec, rec.seq)),
    step,
  );
}

// A below-bound reject buys the rejecting step one more call: the grant keeps
// raiseBudgetSignal from firing on the replay, and the changes verdict is only
// that suppression — never the changes branch, which would route through the
// adjudicator or raise invalid-outcome on the last call.
function grantRejectReplay(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  stepId: string,
): void {
  state.roundGrants[stepId] = (state.roundGrants[stepId] ?? 0) + 1;
  state.verdict = "changes";
  startFixRound(context, state, rec);
}

/**
 * A reject verdict: parks `review-rejected` at the strike bound, else starts
 * the next fix round with the replay the grant buys. A reject without a
 * rejecting step parks: it carries no bound to count against.
 */
export function applyReject(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  step: FlowStep | undefined,
  summary: string,
): void {
  if (step === undefined || parksOnReject(context, rec, step)) {
    state.park = makeCause("review-rejected", summary);
    state.phase = "parked";
    return;
  }
  grantRejectReplay(context, state, rec, step.id);
}
