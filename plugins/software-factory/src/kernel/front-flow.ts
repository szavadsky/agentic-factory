/** Front class and task-type flow shapes: the trivial-flow test and class_types variable. */

import { isVerdictStep } from "./review.js";
import type { FlowDefinition, TaskTypeDefinition } from "./types.js";

/**
 * A trivial flow is one productive step and no acceptance turn: a trivial
 * goal implements in the front's own session. Every other class runs the
 * development type its task names, so a repo's own type is dispatched
 * instead of a flow the kernel hardcodes.
 */
export function isTrivialFlow(flow: FlowDefinition | undefined): boolean {
  return (
    flow !== undefined &&
    flow.steps.length === 1 &&
    flow.steps[0] !== undefined &&
    !isVerdictStep(flow.steps[0] ?? undefined)
  );
}

/** The configured development types, in config order. */
export function developmentTypes(
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
): [string, TaskTypeDefinition][] {
  return Object.entries(taskTypes ?? {}).filter(
    ([, definition]) =>
      definition.kind === "development" && !definition.reserved,
  );
}

/**
 * The `class_types` variable of the task-type follow-up: the configured
 * development types each front class may write. `trivial` is the type on the
 * kernel's trivial flow; `task` is every other development type, so the front
 * picks a repo's own type by its use-when rather than only the built-in one.
 */
export function frontClassTypesVar(
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
  flows?: Readonly<Record<string, FlowDefinition>>,
): string {
  const development = developmentTypes(taskTypes);
  const trivial = development.find(
    ([name, definition]) =>
      name === "trivial" &&
      (flows === undefined || isTrivialFlow(flows[definition.flow])),
  );
  const trivialFlow = trivial?.[1].flow;
  const task = development.filter(
    ([name, definition]) =>
      name !== trivial?.[0] && definition.flow !== trivialFlow,
  );
  return [
    trivial ? `\`${trivial[0]}\` for trivial` : "none for trivial",
    task.length > 0
      ? `${task.map(([name]) => `\`${name}\``).join(" or ")} for task`
      : "none for task",
  ].join(", ");
}
