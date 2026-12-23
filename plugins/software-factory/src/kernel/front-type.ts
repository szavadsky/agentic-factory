import type { SessionRef } from "../harness/types.js";
import { frontTarget, resumeBlocker } from "./flow-context.js";
import { lastFrontRecord } from "./flow-context-front.js";
import type { KernelRuntime, TaskTypeDefinition } from "./types.js";

/**
 * The flow a front class cannot do without: a trivial goal implements in the
 * front's own session, one implement turn and no review, which is this flow.
 * Every other class runs the development type its task names, so a repo's own
 * type is dispatched instead of a flow the kernel hardcodes.
 */
export const FRONT_TRIVIAL_FLOW = "just-implement";

/** The follow-up prompt that writes a task-class front's task file: asked on fresh classification when several development types are configured, and on recovery of a stranded task class with no task file whatever the type count. */
export const FRONT_TYPE_PROMPT = "front-type";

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
): string {
  const development = developmentTypes(taskTypes);
  const trivial = development.find(
    ([, definition]) => definition.flow === FRONT_TRIVIAL_FLOW,
  );
  const task = development.filter(
    ([, definition]) => definition.flow !== FRONT_TRIVIAL_FLOW,
  );
  return [
    trivial ? `\`${trivial[0]}\` for trivial` : "none for trivial",
    task.length > 0
      ? `${task.map(([name]) => `\`${name}\``).join(" or ")} for task`
      : "none for task",
  ].join(", ");
}

/** Whether a task-class front asks the type follow-up: several development types are configured. */
export function asksTypeFollowUp(runtime: KernelRuntime): boolean {
  return developmentTypes(runtime.configs.process.taskTypes).length > 1;
}

/** The type follow-up's turn target and the extra template variable it reads. */
export function frontTypeTurn(
  runtime: KernelRuntime,
  session: SessionRef | undefined,
): { target: ReturnType<typeof frontTarget>; classTypes: string } {
  return {
    target: {
      ...frontTarget(runtime, session),
      prompt: FRONT_TYPE_PROMPT,
      deliverable: "task file",
    },
    classTypes: frontClassTypesVar(runtime.configs.process.taskTypes),
  };
}

/**
 * The session a relaunched type follow-up resumes: the last front turn's, when
 * the front target can still resume it. Otherwise undefined, and the follow-up
 * starts de novo.
 */
export async function strandedFrontSession(
  runtime: KernelRuntime,
): Promise<SessionRef | undefined> {
  const session = lastFrontRecord(await runtime.store.listRecords())?.session;
  if (!session) return undefined;
  const blocked = await resumeBlocker(
    runtime,
    frontTarget(runtime, session),
    session,
    runtime.paths.goalCheckout,
  );
  return blocked === undefined ? session : undefined;
}
