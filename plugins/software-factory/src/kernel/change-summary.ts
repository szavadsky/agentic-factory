/**
 * Role classification and `changeSummary` resolution from a task's flow steps.
 */
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import { bySeq } from "./record-time.js";
import type {
  FlowDefinition,
  FlowStep,
  StepRecord,
  TaskKind,
  TaskTypeDefinition,
} from "./types.js";

/**
 * Reviewer steps of a task flow: steps with `review` or `adjudicate`,
 * excluding kernel-synthesized `stopped-task-settler` turns.
 */
function isReviewerFlowStep(step: FlowStep | undefined): boolean {
  if (!step || isStoppedTaskSettlerStep(step)) return false;
  return step.review === true || step.adjudicate !== undefined;
}

/**
 * Implementer (author) steps of a task flow: agent steps excluding reviewer,
 * adjudicate, QA, steward `resolve`, `checks`, and `stopped-task-settler`.
 */
function isImplementerFlowStep(step: FlowStep | undefined): boolean {
  if (!step || isStoppedTaskSettlerStep(step)) return false;
  if (step.id === "checks" || step.id === "resolve") return false;
  if (step.qa === true || isReviewerFlowStep(step)) return false;
  return true;
}

/**
 * Whether a flow's configured task types (or fallback `resolve` step) make it
 * a merging (development-kind) flow.
 */
export function isDevelopmentFlow(
  flowName: string,
  flow: FlowDefinition,
  taskTypes: Record<string, TaskTypeDefinition> = {},
): boolean {
  const matching = Object.values(taskTypes).filter((t) => t.flow === flowName);
  if (matching.length > 0)
    return matching.some((t) => t.kind === "development");
  return flow.steps.some((step) => step.id === "resolve");
}

/**
 * Whether a step in a task of `kind` requires (and asks for) `changeSummary`:
 * implementer and reviewer steps of development-kind flows only.
 */
export function stepRequiresChangeSummary(
  step: FlowStep | undefined,
  kind: TaskKind | undefined,
): boolean {
  return (
    kind === "development" &&
    (isReviewerFlowStep(step) || isImplementerFlowStep(step))
  );
}

function latestChangeSummary(
  records: readonly StepRecord[],
  slug: string,
  stepIds: ReadonlySet<string>,
): string {
  const matching = records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        stepIds.has(r.step) &&
        r.outcome?.changeSummary?.trim(),
    )
    .sort(bySeq);
  return matching.at(-1)?.outcome?.changeSummary?.trim() ?? "";
}

/**
 * Resolves the agentic change summary for a task's landing commit: the latest
 * reviewer (`review`/`adjudicate`) `changeSummary`, else the latest
 * implementer one (for review-less flows like `trivial`), else empty.
 */
export function changeSummaryOf(
  records: readonly StepRecord[],
  slug: string,
  flow: FlowDefinition,
): string {
  const reviewerIds = new Set(
    flow.steps.filter(isReviewerFlowStep).map((s) => s.id),
  );
  const reviewed = latestChangeSummary(records, slug, reviewerIds);
  if (reviewed !== "") return reviewed;
  const implementerIds = new Set(
    flow.steps.filter(isImplementerFlowStep).map((s) => s.id),
  );
  return latestChangeSummary(records, slug, implementerIds);
}
