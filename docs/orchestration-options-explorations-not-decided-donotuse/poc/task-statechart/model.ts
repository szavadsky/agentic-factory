/**
 * Flow-derived metadata and pure phase helpers shared by the classifier,
 * the compiler and the fold summary. Mirrors the kernel's agent-step order
 * (flow steps minus checks/resolve) and `phaseAfter`.
 */
import { DEFAULT_CHANGE_REQUESTS } from "../../../../plugins/software-factory/src/kernel/change-request-default.js";
import type {
  FlowDefinition,
  FlowStep,
  TaskKind,
} from "../../../../plugins/software-factory/src/kernel/types.js";

export type StepKind = "productive" | "qa" | "review" | "adjudicate";

export interface FlowStepMeta {
  id: string;
  kind: StepKind;
  qa: boolean;
  review: boolean;
  adjudicate?: "last" | "all";
  iterateAuthor?: boolean;
  /** Change-request bound a step's own launches count against (default 2). */
  bound: number;
  /** Total acceptance calls the step's bound allows (bound + 1). */
  reviewLimit: number;
  isAcceptance: boolean;
}

export interface FlowMeta {
  steps: FlowStepMeta[];
  firstStep: string;
  hasResolve: boolean;
  checksBound: number;
  checksLimit: number;
  decideBound: number;
  decideLimit: number;
}

export interface FlowRoutes {
  /** Default fix-round target; absent preserves today's rewind to the first step. */
  fixTarget?: string;
  /** `<step>.<outcome>` or `<kernel>.<outcome>` target overrides. */
  [key: string]: string | undefined;
}

/** A FlowDefinition with the PoC's optional route table. */
export type TaskFlow = FlowDefinition & { routes?: FlowRoutes };

/** The flow steps that dispatch agents, in order (checks/resolve excluded). */
export function flowAgentSteps(flow: FlowDefinition): FlowStep[] {
  return flow.steps.filter((s) => s.id !== "checks" && s.id !== "resolve");
}

export function buildFlowMeta(flow: FlowDefinition): FlowMeta {
  const steps: FlowStepMeta[] = flowAgentSteps(flow).map((step) => {
    const kind: StepKind =
      step.qa === true
        ? "qa"
        : step.review === true
          ? "review"
          : step.adjudicate !== undefined
            ? "adjudicate"
            : "productive";
    const bound = step.changeRequests ?? DEFAULT_CHANGE_REQUESTS;
    return {
      id: step.id,
      kind,
      qa: step.qa === true,
      review: step.review === true,
      ...(step.adjudicate !== undefined ? { adjudicate: step.adjudicate } : {}),
      ...(step.iterateAuthor !== undefined
        ? { iterateAuthor: step.iterateAuthor }
        : {}),
      bound,
      reviewLimit: bound + 1,
      isAcceptance: step.qa === true || step.review === true,
    };
  });
  const checks = flow.steps.find((s) => s.id === "checks");
  const checksBound = checks?.changeRequests ?? DEFAULT_CHANGE_REQUESTS;
  const decideBound = flow.decide?.changeRequests ?? DEFAULT_CHANGE_REQUESTS;
  return {
    steps,
    firstStep: steps[0]?.id ?? "done",
    hasResolve: flow.steps.some((s) => s.id === "resolve"),
    checksBound,
    checksLimit: checksBound + 1,
    decideBound,
    decideLimit: decideBound + 1,
  };
}

export function endPhase(kind: TaskKind): "merge" | "finish" {
  return kind === "spike" ? "finish" : "merge";
}

/** `phaseAfter`: step over adjudicators; past the agent steps is merge/finish. */
export function phaseAfterIndex(
  meta: FlowMeta,
  index: number,
  kind: TaskKind,
): string {
  let at = index;
  while (at < meta.steps.length && meta.steps[at]!.kind === "adjudicate")
    at += 1;
  if (at >= meta.steps.length) return endPhase(kind);
  return meta.steps[at]!.id;
}

export function acceptanceIndex(meta: FlowMeta): number {
  return meta.steps.findIndex((s) => s.isAcceptance);
}

export interface PendingChecksLite {
  nextIndex: number;
  mergeAfter: boolean;
  emptyFix?: { step: string; round: number };
}

/** `advancePendingChecks`'s next phase from the pending checks it drains. */
export function drainPhase(
  meta: FlowMeta,
  kind: TaskKind,
  pending: PendingChecksLite,
): string {
  return pending.mergeAfter
    ? phaseAfterIndex(meta, meta.steps.length, kind)
    : phaseAfterIndex(meta, pending.nextIndex, kind);
}

export function stepMetaOf(
  meta: FlowMeta,
  stepId: string,
): FlowStepMeta | undefined {
  return meta.steps.find((s) => s.id === stepId);
}
