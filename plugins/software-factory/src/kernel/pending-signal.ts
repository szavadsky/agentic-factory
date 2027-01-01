/** The mechanical-signal vocabulary, and the kernel turn that settles it. */

import {
  callLimitForBound,
  DEFAULT_CHANGE_REQUESTS,
} from "./change-request-default.js";
import type { FlowDefinition, FlowStep } from "./types.js";

/** The record step and phase of one stopped-task settler turn. */
export const STOPPED_TASK_SETTLER_STEP = "stopped-task-settler";

/** Prefix for evidence records noting that a branch sync was refused. */
export const SYNC_REFUSED_EVIDENCE_PREFIX = "branch sync refused: ";

/** Whether an evidence record notes a refused branch sync. */
export function isSyncRefusedEvidence(evidence: string | undefined): boolean {
  return (evidence ?? "").startsWith(SYNC_REFUSED_EVIDENCE_PREFIX);
}

/**
 * The stopped-task settler turn is not a configured flow step: a signal raises
 * it, so an explicit `stopped-task-settler.alias` names the settler alias with
 * no borrowed role. Otherwise it reuses the review step's prompt role and
 * alias, or, when the flow has no review step, the first configured agent
 * step's role and alias, without entering any step sequence. Its verdict
 * makes it a verdict step, never a productive one.
 */
export function stoppedTaskSettlerStep(flow: FlowDefinition): FlowStep {
  const configured = (step: FlowStep): boolean =>
    step.role !== undefined || step.alias !== undefined;
  const fallback =
    flow.steps.find((step) => step.review === true && configured(step)) ??
    flow.steps.find(configured);
  const settlerAlias = flow["stopped-task-settler"]?.alias;
  const alias = settlerAlias ?? fallback?.alias;
  return {
    id: STOPPED_TASK_SETTLER_STEP,
    prompt: "stopped-task-settler",
    // A configured settler alias resolves the turn directly; otherwise borrow
    // the fallback step's role so the same choke point (`stepTurn`) resolves
    // it, with the fallback step's alias as the fallback.
    ...(settlerAlias === undefined && fallback?.role !== undefined
      ? { role: fallback.role }
      : {}),
    ...(alias !== undefined ? { alias } : {}),
    review: true,
    deliverable: "verdict",
    changeRequests: stoppedTaskSettlerBound(flow),
  };
}

/** The configured change request bound for stopped-task settler turns. */
function stoppedTaskSettlerBound(flow: FlowDefinition): number {
  return (
    flow["stopped-task-settler"]?.changeRequests ?? DEFAULT_CHANGE_REQUESTS
  );
}

/** The total calls a stopped-task settler turn may make. */
export function stoppedTaskSettlerCallLimit(flow: FlowDefinition): number {
  return callLimitForBound(stoppedTaskSettlerBound(flow));
}

/** Whether the prior calls exhaust the bound; every call counts, approve included. */
export function isLastStoppedTaskSettlerCall(
  flow: FlowDefinition,
  priorCalls: number,
): boolean {
  return priorCalls >= stoppedTaskSettlerBound(flow);
}

export function isStoppedTaskSettlerStep(
  step: FlowStep | string | undefined,
): boolean {
  return typeof step === "string"
    ? step === STOPPED_TASK_SETTLER_STEP
    : step?.id === STOPPED_TASK_SETTLER_STEP;
}
