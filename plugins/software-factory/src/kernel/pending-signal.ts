/** The mechanical-signal vocabulary, and the kernel turn that settles it. */

import {
  callLimitForBound,
  DEFAULT_CHANGE_REQUESTS,
} from "./change-request-default.js";
import { stepChangeMax } from "./flow-steps.js";
import type { FlowDefinition, FlowStep, StepRecord } from "./types.js";

/** The record step and phase of one stopped-task settler turn. */
export const STOPPED_TASK_SETTLER_STEP = "stopped-task-settler";

/** Prefix for evidence records noting that a branch sync was refused. */
export const SYNC_REFUSED_EVIDENCE_PREFIX = "branch sync refused: ";

/** Whether an evidence record notes a refused branch sync. */
export function isSyncRefusedEvidence(evidence: string | undefined): boolean {
  return (evidence ?? "").startsWith(SYNC_REFUSED_EVIDENCE_PREFIX);
}

/**
 * The flow's stuck target. A flow that names none borrows the review step's
 * role and alias, or, without a review step, the first configured agent step's,
 * and enters no step sequence. Its verdict makes it a verdict step, never a
 * productive one.
 */
export function stoppedTaskSettlerStep(flow: FlowDefinition): FlowStep {
  if (flow.on?.stuck !== undefined) return flow.on.stuck;
  const configured = (step: FlowStep): boolean =>
    step.role !== undefined || step.alias !== undefined;
  const fallback =
    flow.steps.find((step) => step.review === true && configured(step)) ??
    flow.steps.find(configured);
  return {
    id: STOPPED_TASK_SETTLER_STEP,
    prompt: "stopped-task-settler",
    // Borrow the fallback step's role so the same choke point (`stepTurn`)
    // resolves the turn, with that step's alias as the fallback.
    ...(fallback?.role !== undefined ? { role: fallback.role } : {}),
    ...(fallback?.alias !== undefined ? { alias: fallback.alias } : {}),
    review: true,
    deliverable: "verdict",
    changes: { max: DEFAULT_CHANGE_REQUESTS },
  };
}

/** The configured change request bound for stopped-task settler turns. */
function stoppedTaskSettlerBound(flow: FlowDefinition): number {
  return stepChangeMax(flow.on?.stuck);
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

/**
 * Whether a step id names the flow's settler. A stuck target the flow also
 * lists takes ordinary turns too, so a record is judged by `isSettlerRecord`.
 */
export function isStoppedTaskSettlerStep(
  step: FlowStep | string | undefined,
  flow?: FlowDefinition,
): boolean {
  const id = typeof step === "string" ? step : step?.id;
  if (id === undefined) return false;
  if (flow !== undefined) return stoppedTaskSettlerStep(flow).id === id;
  return id === STOPPED_TASK_SETTLER_STEP;
}

/**
 * Whether a record is a settler turn: dispatch stamps the pending signal it
 * answered, and the reserved settler step only ever runs for one.
 */
export function isSettlerRecord(
  record: Pick<StepRecord, "step" | "signalKind">,
): boolean {
  return (
    record.signalKind !== undefined || record.step === STOPPED_TASK_SETTLER_STEP
  );
}

/** The task-flow step a turn ran: a settler turn runs the stuck target, any other the listed step. */
export function turnFlowStep(
  flow: FlowDefinition,
  stepId: string,
  settler: boolean,
): FlowStep | undefined {
  if (settler && isStoppedTaskSettlerStep(stepId, flow)) {
    return stoppedTaskSettlerStep(flow);
  }
  return flow.steps.find((step) => step.id === stepId);
}
