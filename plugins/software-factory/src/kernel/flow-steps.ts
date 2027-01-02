/** Flow step lookup and change-target helpers, free of step-name fallbacks. */

import { DEFAULT_CHANGE_REQUESTS } from "./change-request-default.js";
import type { FlowDefinition, FlowStep, StepGitAccess } from "./types.js";

/** Effective git access of a step: explicit `git`, else `read` for review/adjudicate and `write` otherwise. */
export function stepGitAccess(
  step: Pick<FlowStep, "git" | "review" | "qa" | "adjudicate"> | undefined,
): StepGitAccess {
  if (step?.git !== undefined) return step.git;
  if (step?.qa === true) return "write";
  if (step?.review === true || step?.adjudicate !== undefined) return "read";
  return "write";
}

/** A step's change-request bound; the retired `changeRequests` still reads. */
export function stepChangeMax(step: FlowStep | undefined): number {
  if (!step) return DEFAULT_CHANGE_REQUESTS;
  return step.changes?.max ?? step.changeRequests ?? DEFAULT_CHANGE_REQUESTS;
}

/** The step that answers a judge's change requests: its `changes.to` or the first step. */
export function changeTargetStep(
  flow: FlowDefinition,
  judge: FlowStep | undefined,
): FlowStep | undefined {
  const to = judge?.changes?.to;
  if (to !== undefined) return flow.steps.find((step) => step.id === to);
  return flow.steps[0];
}

/** The step that answers red gates: the configured target or the first step. */
export function redStep(flow: FlowDefinition): FlowStep | undefined {
  return flow.on?.red ?? flow.steps[0];
}

/** Where a red-gate repair starts: the red target's normal index, else the start. */
export function repairStart(flow: FlowDefinition): {
  index: number;
  phase: string | undefined;
} {
  const target = redStep(flow);
  if (target === undefined) return { index: 0, phase: flow.steps[0]?.id };
  const index = flow.steps.findIndex((step) => step.id === target.id);
  if (index < 0) return { index: 0, phase: target.id };
  return { index, phase: target.id };
}

/** Target-only steps (configured in `on` and absent from the normal order). */
export function targetOnlySteps(flow: FlowDefinition): FlowStep[] {
  const normalIds = new Set(flow.steps.map((step) => step.id));
  const seen = new Set<string>();
  const out: FlowStep[] = [];
  for (const step of [flow.on?.conflict, flow.on?.red, flow.on?.stuck]) {
    if (!step || normalIds.has(step.id) || seen.has(step.id)) continue;
    seen.add(step.id);
    out.push(step);
  }
  return out;
}

/** Every step a flow names, normal first then target-only. */
export function allFlowSteps(flow: FlowDefinition): FlowStep[] {
  return [...flow.steps, ...targetOnlySteps(flow)];
}

/** Find a step by id among the normal steps and the trouble targets. */
export function flowStepById(
  flow: FlowDefinition,
  id: string,
): FlowStep | undefined {
  return allFlowSteps(flow).find((step) => step.id === id);
}
