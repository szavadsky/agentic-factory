import type { SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import { formatStop, infraCause } from "./cause.js";
import {
  type FrontClass,
  FrontClassError,
  frontTarget,
  readFrontClass,
} from "./flow-context.js";
import {
  frontPackPath,
  ingestionStop,
  runStepsAfterFront,
} from "./front-steps.js";
import {
  asksTypeFollowUp,
  developmentTypes,
  FRONT_TRIVIAL_FLOW,
  frontTypeTurn,
  strandedFrontSession,
} from "./front-type.js";
import type { FrontResult } from "./front-types.js";
import { gateCommandsText, InfraError } from "./infra.js";
import { CODE_MAP_FILE, runIngestionSteps } from "./ingestion.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { triageIntentSlugs } from "./intent.js";
import { hasStopFile } from "./launch-bounds.js";
import { scanInbox } from "./mailbox.js";
import {
  classifyTurn,
  outageStopOf,
  runWithOutageRetry,
} from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import {
  parseTaskFile,
  TaskFileError,
  taskStatuses,
  validateTaskGraph,
} from "./tasks.js";
import type {
  KernelRuntime,
  State,
  TaskFile,
  TaskTypeDefinition,
} from "./types.js";

export type { FrontResult } from "./front-types.js";

interface FrontRunOptions {
  iteration: number;
  /** Derived state at launch: a terminal continuation's base is history. */
  state: State;
}

const CLASS_FILE = "class.yaml";

/**
 * The flow finding for a front task whose class it does not fit: `trivial`
 * needs the kernel's trivial flow, and `task` needs a configured development
 * type's flow (never the trivial one, whose class carries the front-session
 * behaviour). An unconfigured type never reaches here: `parseTaskFile` refuses
 * it, so the front's turn can repair the type instead of the launch falling
 * back to a default flow.
 */
function frontTaskFlowFinding(
  runtime: KernelRuntime,
  cls: FrontClass["class"],
  task: TaskFile,
): string | undefined {
  // A bigger class writes no task; the count check owns a stray file.
  if (cls === "bigger") return undefined;
  if (cls === "trivial") {
    return task.flow === FRONT_TRIVIAL_FLOW
      ? undefined
      : `front task "${task.slug}" uses flow "${task.flow}"; class "trivial" needs "${FRONT_TRIVIAL_FLOW}"`;
  }
  const flows = developmentTypes(runtime.configs.process.taskTypes)
    .map(([, definition]) => definition.flow)
    .filter((flow) => flow !== FRONT_TRIVIAL_FLOW);
  return flows.includes(task.flow)
    ? undefined
    : `front task "${task.slug}" uses flow "${task.flow}"; class "task" needs a configured development type's flow`;
}

/** A front output the script refuses; the launch ends as infra, never as a default class. */
class FrontError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrontError";
  }
}

/**
 * One front task file's class finding, or its unconfigured type. Any other
 * malformation is the post-turn validation's finding and reads as none here.
 */
function frontTaskFinding(
  runtime: KernelRuntime,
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
 * naming a type no config carries earns the delivery-repair ask instead of
 * ending the launch as infra. Unreadable artefacts and graph findings stay
 * with `validateFrontTasks`: this names only what the front's own files say
 * about its class, and the repair asks it to correct them.
 */
async function frontTypeFindings(runtime: KernelRuntime): Promise<string[]> {
  let cls: FrontClass | null;
  try {
    cls = readFrontClass(runtime);
  } catch (err) {
    // A malformed class.yaml is the post-turn check's finding.
    if (err instanceof FrontClassError) return [];
    throw err;
  }
  // A bigger class writes no task, so it has no front file to check.
  if (!cls || cls.class === "bigger") return [];
  const findings: string[] = [];
  for (const [slug, text] of await runtime.store.tasks.texts()) {
    const finding = frontTaskFinding(runtime, cls.class, slug, text);
    if (finding) findings.push(finding);
  }
  return findings;
}

async function readFrontTasks(runtime: KernelRuntime): Promise<TaskFile[]> {
  const tasks: TaskFile[] = [];
  for (const [slug, text] of await runtime.store.tasks.texts()) {
    try {
      tasks.push(parseTaskFile(text, slug, runtime.configs.process.taskTypes));
    } catch (err) {
      throw new FrontError(
        err instanceof TaskFileError
          ? err.message
          : `task "${slug}" is unreadable`,
      );
    }
  }
  return tasks;
}

/**
 * The front's task file gets the same `tasks.ts` validation as a PM file: parse,
 * graph (slug, deps, base), and the run-config tier pre-flight would have
 * checked had the file existed before launch.
 */
async function validateFrontTasks(
  runtime: KernelRuntime,
  cls: FrontClass,
  state: State,
): Promise<void> {
  const tasks = await readFrontTasks(runtime);
  const findings = validateTaskGraph(tasks, { status: taskStatuses(state) });
  if (findings.length > 0) {
    throw new FrontError(
      `front task files are invalid: ${findings.join("; ")}`,
    );
  }
  if (tasks.length !== 1) {
    throw new FrontError(
      `class "${cls.class}" needs exactly one task file, found ${tasks.length}`,
    );
  }
  const task = tasks.find((candidate) => candidate.slug === cls.slug);
  if (!task) {
    throw new FrontError(
      `class.yaml names slug "${cls.slug}" but ${runtime.store.tasks.path(cls.slug ?? "")} does not exist`,
    );
  }
  if (task.kind !== "development") {
    throw new FrontError(
      `front task "${task.slug}" has kind "${task.kind}"; the front writes a development task`,
    );
  }
  const flowFinding = frontTaskFlowFinding(runtime, cls.class, task);
  if (flowFinding) throw new FrontError(flowFinding);
  if (
    task.tier &&
    task.tier !== "default" &&
    !runtime.configs.run.aliases[task.tier]
  ) {
    throw new FrontError(
      `front task "${task.slug}" names tier "${task.tier}", which is not a run-config alias`,
    );
  }
}

async function resultFor(
  runtime: KernelRuntime,
  cls: FrontClass,
  opts: { ran: boolean; iteration: number; state: State },
): Promise<FrontResult> {
  const packRel = runtime.store.iterations.rel(
    opts.iteration,
    "context-pack.md",
  );
  // Every class gets a pack: a bigger front hands it to the architect, a
  // trivial/task front leaves it as the implementer's briefing, delivered as
  // the implement prompt's front_pack variable.
  if (opts.ran) {
    const pack = await runtime.store.iterations.read(
      opts.iteration,
      "context-pack.md",
    );
    if (pack === null || pack.length === 0) {
      throw new FrontError(
        `front classified ${cls.class} but wrote no context pack at ${packRel}`,
      );
    }
  }
  if (cls.class === "bigger") {
    return opts.ran
      ? { action: "boundary", packPath: packRel }
      : { action: "boundary" };
  }
  await validateFrontTasks(runtime, cls, opts.state);
  return { action: "dispatch" };
}

/**
 * The template variables a front turn reads. The front writes its pack; the
 * script owns the directory so the agent never has to create a path outside
 * the goal artifacts.
 */
async function frontTurnVars(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
): Promise<Record<string, string>> {
  const packPath = await frontPackPath(runtime, opts.iteration);
  const codeMapPath = await runtime.store.localPath({
    area: "goal",
    rel: CODE_MAP_FILE,
  });
  return {
    iteration: String(opts.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: runtime.store.plans.path,
    tasks_dir: runtime.store.tasks.dir,
    class_path: runtime.store.pathOf({ area: "goal", rel: CLASS_FILE }),
    pack_path: packPath,
    checkout: runtime.paths.goalCheckout,
    setup_command: runtime.configs.repo.setup.join(" && ") || "none",
    gate_commands: gateCommandsText(
      runtime.store.goalDir,
      runtime.configs.repo.gates,
    ),
    code_map_path: codeMapPath,
  };
}

/** Runs the front's agent turn against the prepared context pack. */
async function runFrontTurn(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
  target: ReturnType<typeof frontTarget>,
  vars: Record<string, string>,
  session?: SessionRef,
): Promise<Awaited<ReturnType<typeof runAgentTurn>>> {
  return await runBoundaryTurn(
    runtime,
    { iteration: opts.iteration, step: "front" },
    () =>
      runWithOutageRetry(runtime, () =>
        runAgentTurn(runtime, {
          target,
          cwd: runtime.paths.goalCheckout,
          meta: { iteration: opts.iteration, step: "front", round: 1 },
          vars,
          ...(session ? { session } : {}),
          expectation: KERNEL_TURN_STEPS.front,
          outcomeSchema: kernelStepOutcomeSchema("front"),
          validate: () => frontTypeFindings(runtime),
        }),
      ),
  );
}

/** The infra/blocked result for a front turn that did not finish cleanly. */
function frontTurnFailure(
  result: Awaited<ReturnType<typeof runAgentTurn>>,
): FrontResult | undefined {
  const stop = result.record.stop;
  const classified = classifyTurn(result);
  const outage = outageStopOf(classified);
  if (outage) {
    return {
      action: "infra",
      cause: `front turn stopped on infrastructure: ${infraCause(outage)}`,
      stopCause: outage.cause,
      stopDetails: outage.details,
    };
  }
  if (!result.outcome) {
    return {
      action: "infra",
      cause: `front turn produced no outcome (${formatStop(result.record.stop)})`,
      stopCause: stop?.kind === "infra" ? stop.cause : undefined,
      stopDetails: stop?.kind === "infra" ? stop.details : undefined,
    };
  }
  if (result.outcome.status === "blocked") {
    return { action: "blocked", cause: result.outcome.summary };
  }
  if (result.outcome.status !== "done") {
    return {
      action: "infra",
      cause: `front turn ended ${result.outcome.status}: ${result.outcome.summary}`,
    };
  }
  return undefined;
}

/**
 * The front's bigger-goal slug triage: one intent turn adds the annotations
 * that key the architect's delivery status. A triage that did not deliver is the
 * front phase's stop, never a silent pass to the architect.
 */
async function triageBiggerGoal(
  runtime: KernelRuntime,
  iteration: number,
): Promise<FrontResult | undefined> {
  const triage = await triageIntentSlugs(runtime, iteration);
  if (!triage) return undefined;
  return {
    action: triage.blocked ? "blocked" : "infra",
    cause: triage.cause,
    step: "intent",
    stopCause: triage.stopCause,
    stopDetails: triage.stopDetails,
  };
}

/** The type follow-up turn; a stop result when it did not finish cleanly. */
async function runTypeFollowUp(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
  vars: Record<string, string>,
  session: SessionRef | undefined,
): Promise<FrontResult | undefined> {
  const { target, classTypes } = frontTypeTurn(runtime, session);
  const typed = await runFrontTurn(
    runtime,
    opts,
    target,
    { ...vars, class_types: classTypes },
    session,
  );
  const failure = frontTurnFailure(typed);
  if (failure) return failure;
  return hasStopFile(runtime) ? { action: "stop-file" } : undefined;
}

/**
 * A type follow-up killed before it wrote the task leaves a task class and no
 * task file for its slug. Relaunch asks the follow-up once on the front's
 * session (de novo when none resumes); a bad type file still fails the turn's
 * own validation.
 */
async function recoverStrandedTypeFollowUp(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
  existing: FrontClass,
): Promise<FrontResult | undefined> {
  if (existing.class !== "task" || !existing.slug) return undefined;
  if ((await runtime.store.tasks.texts()).has(existing.slug)) return undefined;
  return await runTypeFollowUp(
    runtime,
    opts,
    await frontTurnVars(runtime, opts),
    await strandedFrontSession(runtime),
  );
}

/** Whether an earlier front turn started for this goal (sealed or unsealed). */
async function frontClassified(runtime: KernelRuntime): Promise<boolean> {
  return (await runtime.store.listRecords()).some(
    (record) => record.actor === "agent" && record.step === "front",
  );
}

/** Resumes a goal whose class the front already wrote: only the steps run. */
async function resumeClassified(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
  existing: FrontClass,
): Promise<FrontResult> {
  if (hasStopFile(runtime)) return { action: "stop-file" };
  // A pre-written class is not a front classification: only a goal an earlier
  // front turn classified gets its triage retried.
  if (existing.class === "bigger" && (await frontClassified(runtime))) {
    const triage = await triageBiggerGoal(runtime, opts.iteration);
    if (triage) return triage;
  }
  const stranded = await recoverStrandedTypeFollowUp(runtime, opts, existing);
  if (stranded) return stranded;
  const stop = await runStepsAfterFront(runtime, opts.iteration);
  if (stop) return stop;
  return await resultFor(runtime, existing, {
    ran: false,
    iteration: opts.iteration,
    state: opts.state,
  });
}

/** Runs the classifier turn and the configured steps on either side of it. */
async function classifyFront(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
): Promise<FrontResult> {
  if (hasStopFile(runtime)) return { action: "stop-file" };
  const target = frontTarget(runtime);
  const before = await runIngestionSteps(runtime, opts.iteration);
  if (hasStopFile(runtime)) return { action: "stop-file" };
  if (before.cause) return ingestionStop(before);
  const vars = await frontTurnVars(runtime, opts);
  const result = await runFrontTurn(runtime, opts, target, vars);
  const failure = frontTurnFailure(result);
  if (failure) return failure;
  const cls = readFrontClass(runtime);
  if (!cls) {
    return {
      action: "infra",
      cause: `front turn wrote no ${CLASS_FILE} at ${runtime.store.pathOf({ area: "goal", rel: CLASS_FILE })}`,
      step: "front",
    };
  }
  if (hasStopFile(runtime)) return { action: "stop-file" };
  // The bigger goal's intent gets its slug annotations before any later step
  // reads it; the front's pack only notes the gap.
  if (cls.class === "bigger") {
    const triage = await triageBiggerGoal(runtime, opts.iteration);
    if (triage) return triage;
  }
  // A task class with several development types writes its task in a
  // follow-up turn: the type choice gets its own ask on the same session.
  if (cls.class === "task" && asksTypeFollowUp(runtime)) {
    const stop = await runTypeFollowUp(
      runtime,
      opts,
      vars,
      result.record.session,
    );
    if (stop) return stop;
  }
  const after = await runStepsAfterFront(runtime, opts.iteration);
  if (after) return after;
  return await resultFor(runtime, cls, {
    ran: true,
    iteration: opts.iteration,
    state: opts.state,
  });
}

/**
 * The front consult, run before the architect boundary. A goal that already has
 * a plan or a class.yaml skips the turn: the class only changes by escalation.
 * The front prepares the context pack; a bigger one hands it to the architect,
 * while a trivial or task front writes exactly one task and the launch
 * dispatches it without a boundary. Any front failure is infra, never a silent
 * default to bigger.
 */
export async function runFront(
  runtime: KernelRuntime,
  opts: FrontRunOptions,
): Promise<FrontResult> {
  try {
    if (await runtime.store.plans.exists()) return { action: "boundary" };
    // The front has no steer variable and cannot answer one; the architect
    // boundary is the only steer consumer, so a pending steer must not be
    // skipped by a class that would dispatch without it.
    if ((await scanInbox(runtime.store)).length > 0)
      return { action: "boundary" };
    const existing = readFrontClass(runtime);
    return existing
      ? await resumeClassified(runtime, opts, existing)
      : await classifyFront(runtime, opts);
  } catch (err) {
    if (err instanceof InfraError)
      return { action: "infra", step: "infra", cause: err.message };
    if (err instanceof FrontError || err instanceof FrontClassError) {
      return { action: "infra", cause: err.message };
    }
    throw err;
  }
}
