import type { SessionRef } from "../harness/types.js";
import type { StepEnv } from "./acceptance/types.js";
import {
  frontTarget,
  resumeBlocker,
  type FrontClass,
  FrontClassError,
  readFrontClass,
} from "./flow-context.js";
import { lastFrontRecord } from "./flow-context-front.js";
import { FRONT_TYPE_PROMPT } from "./prompt-flow-names.js";
import {
  developmentTypes,
  frontClassTypesVar,
  isTrivialFlow,
} from "./front-flow.js";
import { parseTaskFile, TaskFileError } from "./tasks.js";
import type { KernelRuntime, TaskFile } from "./types.js";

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
    classTypes: frontClassTypesVar(
      runtime.configs.process.taskTypes,
      runtime.configs.process.flows,
    ),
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

/**
 * The flow finding for a front task whose class it does not fit: `trivial`
 * needs the kernel's trivial flow, and `task` needs a configured development
 * type's flow (never the trivial one, whose class carries the front-session
 * behaviour). An unconfigured type never reaches here: `parseTaskFile` refuses
 * it, so the front's turn can repair the type instead of the launch falling
 * back to a default flow.
 */
export function frontTaskFlowFinding(
  runtime: StepEnv,
  cls: FrontClass["class"],
  task: TaskFile,
): string | undefined {
  // A bigger class writes no task; the count check owns a stray file.
  if (cls === "bigger") return undefined;
  const flows = runtime.configs.process.flows ?? {};
  if (cls === "trivial") {
    return isTrivialFlow(flows[task.flow])
      ? undefined
      : `front task "${task.slug}" uses flow "${task.flow}"; class "trivial" needs a single-step flow`;
  }
  const development = developmentTypes(runtime.configs.process.taskTypes);
  const trivial = development.find(
    ([name, definition]) =>
      name === "trivial" && isTrivialFlow(flows[definition.flow]),
  );
  const allowed = development
    .filter(
      ([name, definition]) =>
        name !== trivial?.[0] && definition.flow !== trivial?.[1].flow,
    )
    .map(([, definition]) => definition.flow);
  return allowed.includes(task.flow)
    ? undefined
    : `front task "${task.slug}" uses flow "${task.flow}"; class "task" needs a configured development type's flow`;
}

/**
 * One front task file's class finding, or its unconfigured type. Any other
 * malformation is the post-turn validation's finding and reads as none here.
 */
function frontTaskFinding(
  runtime: StepEnv,
  cls: FrontClass["class"],
  slug: string,
  text: string,
): string | undefined {
  let task: TaskFile;
  try {
    task = parseTaskFile(text, slug, runtime.configs.process.taskTypes);
  } catch (err) {
    if (!(err instanceof TaskFileError)) throw err;
    return err.kind === "unconfigured-type" ? err.message : undefined;
  }
  return frontTaskFlowFinding(runtime, cls, task);
}

/**
 * The class and type findings a front turn can repair in-session, so a task
 * naming a type no config carries earns the delivery-repair ask, not an infra
 * stop. Unreadable artefacts and graph findings stay with `validateFrontTasks`:
 * this names only what the front's own files say about its class.
 */
export async function frontTypeFindings(env: StepEnv): Promise<string[]> {
  let cls: FrontClass | null;
  try {
    cls = readFrontClass(env);
  } catch (err) {
    // A malformed class.yaml is the post-turn check's finding.
    if (err instanceof FrontClassError) return [];
    throw err;
  }
  // A bigger class writes no task, so it has no front file to check.
  if (!cls || cls.class === "bigger") return [];
  const findings: string[] = [];
  for (const [slug, text] of await env.store.tasks.texts()) {
    const finding = frontTaskFinding(env, cls.class, slug, text);
    if (finding) findings.push(finding);
  }
  return findings;
}
