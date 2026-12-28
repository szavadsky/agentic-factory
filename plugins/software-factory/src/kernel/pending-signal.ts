/** The mechanical-signal vocabulary, and the kernel turn that decides it. */
import type { FlowDefinition, FlowStep } from "./types.js";
import {
  DEFAULT_CHANGE_REQUESTS,
  callLimitForBound,
} from "./change-request-default.js";

/** The record step and phase of one decide turn. */
export const DECIDE_STEP = "decide";

/**
 * The decide turn is not a configured flow step: a signal raises it, so an
 * explicit `flow.decide.alias` names the decider with no borrowed role.
 * Otherwise it reuses the reviewer's prompt role and alias without entering
 * any step sequence. Its verdict makes it a verdict step, never a productive
 * one.
 */
export function decideStep(flow: FlowDefinition): FlowStep {
  const review = flow.steps.find((step) => step.review === true);
  const decideAlias = flow.decide?.alias;
  return {
    id: DECIDE_STEP,
    prompt: "decider",
    // A configured decide alias resolves the turn directly; otherwise borrow
    // the reviewer's role so the same choke point (`stepTurn`) resolves it,
    // with the reviewer's default alias as the fallback.
    ...(decideAlias === undefined && review?.role !== undefined
      ? { role: review.role }
      : {}),
    alias:
      decideAlias === undefined ? (review?.alias ?? "reviewer") : decideAlias,
    review: true,
    deliverable: "verdict",
    changeRequests: decideChangeRequestBound(flow),
  };
}

/** The configured change request bound for decide turns. */
function decideChangeRequestBound(flow: FlowDefinition): number {
  return flow.decide?.changeRequests ?? DEFAULT_CHANGE_REQUESTS;
}

/** The total calls a decide turn may make. */
export function decideCallLimit(flow: FlowDefinition): number {
  return callLimitForBound(decideChangeRequestBound(flow));
}

/** Whether the prior calls exhaust the bound; every call counts, approve included. */
export function isLastDecideCall(
  flow: FlowDefinition,
  priorCalls: number,
): boolean {
  return priorCalls >= decideChangeRequestBound(flow);
}

export function isDecideStep(step: FlowStep | string | undefined): boolean {
  return typeof step === "string"
    ? step === DECIDE_STEP
    : step?.id === DECIDE_STEP;
}
