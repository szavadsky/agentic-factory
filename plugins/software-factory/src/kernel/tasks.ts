import yaml from "yaml";
import { z } from "zod";
import { parseRecord } from "./findings.js";
import { fixesSchema } from "./task-fixes.js";
import { deadDepFindings } from "./task-deps.js";
import { splitTaskFrontmatter } from "./task-frontmatter.js";
import type {
  FlowDefinition,
  State,
  TaskFile,
  TaskKind,
  TaskStatus,
  TaskTypeDefinition,
} from "./types.js";

/** The flow a task file gets when its frontmatter names none. */
export const DEFAULT_FLOW = "implement-review";

/** The goal architect's id; an epic's architect id is its epic name. */
export const MAIN_ARCHITECT = "main";

/** The architect that owns a task's scope: its epic's id, or the goal's. */
export function taskArchitect(task: Pick<TaskFile, "epic">): string {
  return task.epic ?? MAIN_ARCHITECT;
}

/**
 * Task frontmatter shape: the one schema that validates task files and
 * renders the prompt skeleton. Unknown keys are refused, so an undeclared
 * alias such as the old `after` is a finding, never a silent override.
 * Field descriptions are the prompt-facing wording, as on `outcomeSchema`.
 */
export const taskFrontmatterSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .describe("namespaced kebab-case, matches the file name"),
    title: z.string().trim().min(1).describe("one line"),
    type: z
      .string()
      .min(1)
      .optional()
      .describe(
        "one of the configured task types; it supplies flow, kind and schema",
      ),
    kind: z
      .enum(["task", "spike", "development"])
      .optional()
      .describe(
        "legacy: the task type supplies it; development merges, spike finishes with findings",
      ),
    flow: z
      .string()
      .min(1)
      .optional()
      .describe("legacy: the task type supplies it"),
    deps: z
      .array(z.string().describe("a slug that must merge first"))
      .default([]),
    relatedIntentSlugs: z
      .array(z.string().trim().min(1))
      .default([])
      .describe(
        "the goal intent's [[Slug]]s this task serves, without brackets, copied from the plan bullet's reqs; empty for foundational or exploratory work",
      ),
    epic: z
      .string()
      .min(1)
      .optional()
      .describe("the epic that owns this task; absent means goal-level work"),
    tier: z
      .string()
      .min(1)
      .optional()
      .describe("default, or a run-config alias"),
    revision: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("one more than the parked revision when amending"),
    base: z
      .string()
      .min(1)
      .optional()
      .describe("the parked slug this continues"),
    milestone: z.string().min(1).optional().describe("plan milestone slug"),
    source: z
      .string()
      .default("")
      .describe("plan heading, front, steer, stall or plan-check turn"),
    design: z
      .array(z.string().trim().min(1))
      .default([])
      .describe("plan headings carried verbatim, optional `#Lstart-Lend`"),
    envNotes: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .describe("one environment fact, flake or workaround"),
      )
      .optional()
      .describe(
        "infra facts, known flakes and workarounds for this task's implementer turns",
      ),
    repairTurns: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("outcome-repair turns for this task's turns"),
    turnMinutes: z
      .number()
      .finite()
      .positive()
      .optional()
      .describe("per-turn wall bound in minutes"),
    advisory: z
      .boolean()
      .optional()
      .describe(
        "this task's checks are advisory: recorded and shown, never blocking",
      ),
    fixes: fixesSchema,
  })
  .strict();

export class TaskFileError extends Error {
  readonly kind: "unconfigured-type" | "malformed";
  constructor(message: string, kind: "unconfigured-type" | "malformed") {
    super(message);
    this.name = "TaskFileError";
    this.kind = kind;
  }
}

/** Slugs are namespaced by epic (`epic.name`), immutable, safe as branch and file name. */
const TASK_SLUG_REGEX = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function isValidTaskSlug(slug: string): boolean {
  return (
    TASK_SLUG_REGEX.test(slug) && !slug.includes("..") && slug.length <= 120
  );
}

/**
 * One schema issue as the operator-facing sentence. Field-specific wording
 * stays stable for the artifact gate and existing repairs; an undeclared
 * `after` names the declared field that replaced it.
 */
function frontmatterIssue(
  issue: z.core.$ZodIssue,
  fileSlug: string,
  meta: Record<string, unknown>,
): string {
  if (issue.code === "unrecognized_keys") {
    const others = issue.keys.filter((key) => key !== "after");
    if (issue.keys.includes("after")) {
      const also =
        others.length > 0
          ? `; also undeclared: ${others.map((key) => `"${key}"`).join(", ")}`
          : "";
      return `frontmatter "after" is not accepted: use "deps"${also}`;
    }
    const accepted = Object.keys(taskFrontmatterSchema.shape).join(", ");
    return `frontmatter has undeclared key(s) ${issue.keys.map((key) => `"${key}"`).join(", ")}: accepted keys are ${accepted}`;
  }
  const field = String(issue.path[0] ?? "");
  if (field === "kind") {
    return `task "${fileSlug}" has kind "${String(meta.kind)}": expected "development" or "spike" (legacy "task" reads as development)`;
  }
  if (field === "title") {
    return typeof meta.title === "string"
      ? `task "${fileSlug}" has no title`
      : `frontmatter "title" must be a string`;
  }
  const expected: Record<string, string> = {
    slug: "a non-empty string",
    type: "a non-empty string",
    flow: "a non-empty string",
    deps: "a list of strings",
    relatedIntentSlugs: "a list of non-empty strings",
    tier: "a non-empty string",
    revision: "a non-negative integer",
    base: "a non-empty string",
    milestone: "a non-empty string",
    source: "a string",
    design: "a list of non-empty strings",
    envNotes: "a list of non-empty strings",
    repairTurns: "a non-negative integer",
    turnMinutes: "a positive number",
    advisory: "a boolean",
  };
  return expected[field]
    ? `frontmatter "${field}" must be ${expected[field]}`
    : `frontmatter "${field || "(root)"}": ${issue.message}`;
}

/**
 * The flow and kind a named type supplies. A missing type is a file finding:
 * the config that should carry it is not the file's problem to guess around.
 */
function resolveTaskType(
  fileSlug: string,
  type: string,
  taskTypes: Record<string, TaskTypeDefinition>,
): { kind: TaskKind; flow: string; nogit?: boolean; promote?: boolean } {
  const definition = Object.hasOwn(taskTypes, type)
    ? taskTypes[type]
    : undefined;
  if (!definition) {
    throw new TaskFileError(
      `task "${fileSlug}" has type "${type}": type "${type}" is not configured`,
      "unconfigured-type",
    );
  }
  return {
    kind: definition.kind,
    flow: definition.flow,
    ...(definition.nogit ? { nogit: true } : {}),
    ...(definition.promote ? { promote: true } : {}),
  };
}

/**
 * Parses one task file through `taskFrontmatterSchema`. The file name is
 * authoritative for the slug: a frontmatter slug that disagrees with it is a
 * validation finding, not a silent rename. A file naming a type takes its
 * flow and kind from that configured type; a legacy file declares them itself.
 */
export function parseTaskFile(
  text: string,
  fileSlug: string,
  taskTypes: Record<string, TaskTypeDefinition> = {},
): TaskFile {
  const sections = splitTaskFrontmatter(text);
  if (!sections) {
    throw new TaskFileError(
      `task "${fileSlug}" has no --- frontmatter ---`,
      "malformed",
    );
  }
  let meta: Record<string, unknown> = {};
  const parsed = parseRecord(sections.yaml, taskFrontmatterSchema, {
    empty: {},
    prepare: (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new TaskFileError(
          `task "${fileSlug}" frontmatter is not a mapping`,
          "malformed",
        );
      }
      meta = raw as Record<string, unknown>;
      // Tasks have no file scope: a legacy `scope` key is accepted and ignored.
      delete meta.scope;
      return { ...meta, slug: meta.slug ?? fileSlug };
    },
    formatIssue: (issue) => frontmatterIssue(issue, fileSlug, meta),
  });
  if (!parsed.ok) {
    throw new TaskFileError(
      parsed.kind === "yaml"
        ? `task "${fileSlug}" frontmatter is not valid YAML: ${parsed.message}`
        : parsed.findings.join("; "),
      "malformed",
    );
  }
  const { data } = parsed;
  if (data.slug !== fileSlug) {
    throw new TaskFileError(
      `task file "${fileSlug}" declares slug "${data.slug}": slugs are immutable and file names authoritative`,
      "malformed",
    );
  }
  const type = data.type;
  const legacy = ["kind", "flow"].filter((key) => meta[key] !== undefined);
  if (type !== undefined && legacy.length > 0) {
    throw new TaskFileError(
      `task "${fileSlug}" names type "${type}" and legacy ${legacy.join(" and ")}: the type supplies flow and kind`,
      "malformed",
    );
  }
  const resolved =
    type !== undefined
      ? resolveTaskType(fileSlug, type, taskTypes)
      : {
          kind: (data.kind === "spike" ? "spike" : "development") as TaskKind,
          flow: data.flow ?? DEFAULT_FLOW,
          nogit: false,
        };
  return {
    ...data,
    ...resolved,
    revision: data.revision ?? 0,
    body: sections.body.trim(),
  };
}

export function renderTaskFile(task: TaskFile): string {
  const front: Record<string, unknown> = {
    slug: task.slug,
    title: task.title,
  };
  if (task.type !== undefined) front.type = task.type;
  else Object.assign(front, { kind: task.kind, flow: task.flow });
  front.deps = task.deps;
  if (task.relatedIntentSlugs.length > 0)
    front.relatedIntentSlugs = task.relatedIntentSlugs;
  if (task.epic !== undefined) front.epic = task.epic;
  if (task.tier) front.tier = task.tier;
  if (task.revision > 0) front.revision = task.revision;
  if (task.base) front.base = task.base;
  if (task.milestone !== undefined) front.milestone = task.milestone;
  if (task.source) front.source = task.source;
  if (task.design?.length) front.design = task.design;
  if (task.envNotes?.length) front.envNotes = task.envNotes;
  if (task.repairTurns !== undefined) front.repairTurns = task.repairTurns;
  if (task.turnMinutes !== undefined) front.turnMinutes = task.turnMinutes;
  if (task.advisory !== undefined) front.advisory = task.advisory;
  if (task.fixes?.length) front.fixes = task.fixes;
  return `---\n${yaml.stringify(front).trimEnd()}\n---\n\n${task.body.trim()}\n`;
}

/** The statuses that still have work left; every other status is history. */
const LIVE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "pending",
  "ready",
  "running",
]);

/**
 * A task the state has no entry for is live work, never history: a file the PM
 * wrote this turn has no record yet.
 */
function isLive(status: TaskStatus | undefined): boolean {
  return status === undefined || LIVE_STATUSES.has(status);
}

/**
 * The `status` option `validateTaskGraph` reads. It covers every slug the state
 * knows, including a terminal slug whose task file is gone: a cancelled base
 * still names its state on a live continuation.
 */
export function taskStatuses(state: State): Map<string, TaskStatus> {
  return new Map(
    Object.entries(state.tasks).map(([slug, task]) => [slug, task.status]),
  );
}

/**
 * Script-checkable plan properties; returns human-readable findings, empty when
 * valid. `status` names the derived task statuses; without it every file is
 * live. A base edge is history once its continuation is terminal — the base
 * landed or was cancelled after the continuation did, and no PM turn can derive
 * the edge away. A live continuation names a base that is not parked by the
 * base's state (merged, finished, cancelled, or not parked at all).
 */
/** Slug, duplicate and epic findings; registers the task by slug. */
function taskFieldFindings(
  task: TaskFile,
  bySlug: Map<string, TaskFile>,
): string[] {
  const findings: string[] = [];
  if (!isValidTaskSlug(task.slug)) {
    findings.push(
      `slug "${task.slug}" is not namespaced kebab-case (example: auth.token-refresh)`,
    );
  }
  if (bySlug.has(task.slug)) {
    findings.push(`slug "${task.slug}" is declared twice`);
  }
  if (task.epic !== undefined) {
    if (!/^[a-z0-9-]+$/.test(task.epic)) {
      findings.push(
        `task "${task.slug}" names epic "${task.epic}": an epic id is [a-z0-9-]+`,
      );
    } else if (!task.slug.startsWith(`${task.epic}.`)) {
      findings.push(
        `task "${task.slug}" names epic "${task.epic}": an epic's tasks are named "${task.epic}.<name>"`,
      );
    }
  }
  bySlug.set(task.slug, task);
  return findings;
}

/** Missing or self-referencing dependency findings. */
function depFindings(
  task: TaskFile,
  bySlug: ReadonlyMap<string, TaskFile>,
): string[] {
  const findings: string[] = [];
  for (const dep of task.deps) {
    if (!bySlug.has(dep)) {
      findings.push(`task "${task.slug}" depends on missing task "${dep}"`);
    }
    if (dep === task.slug) {
      findings.push(`task "${task.slug}" depends on itself`);
    }
  }
  return findings;
}

/** Findings for one task's base edge, given the other tasks' statuses. */
function baseFindings(
  task: TaskFile,
  bySlug: ReadonlyMap<string, TaskFile>,
  status: ReadonlyMap<string, TaskStatus> | undefined,
): string[] {
  if (task.base === undefined) return [];
  // A terminal continuation is history: its base was cancelled or landed
  // afterwards and no PM turn can change that edge.
  if (status && !isLive(status.get(task.slug))) return [];
  const baseStatus = status?.get(task.base);
  if (baseStatus === "parked") return [];
  if (
    baseStatus === "merged" ||
    baseStatus === "finished" ||
    baseStatus === "cancelled"
  ) {
    return [
      `task "${task.slug}" continues "${task.base}", which is ${baseStatus}`,
    ];
  }
  if (!bySlug.has(task.base)) {
    return [`task "${task.slug}" continues missing task "${task.base}"`];
  }
  if (status !== undefined) {
    return [
      `task "${task.slug}" continues "${task.base}", which is not parked`,
    ];
  }
  return [];
}

/** Dependency-cycle findings over the registered tasks. */
function cycleFindings(bySlug: ReadonlyMap<string, TaskFile>): string[] {
  const findings: string[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const walkTaskDeps = (slug: string, path: string[]): void => {
    if (done.has(slug)) return;
    if (visiting.has(slug)) {
      findings.push(`dependency cycle: ${[...path, slug].join(" -> ")}`);
      return;
    }
    visiting.add(slug);
    for (const dep of bySlug.get(slug)?.deps ?? []) {
      if (bySlug.has(dep)) walkTaskDeps(dep, [...path, slug]);
    }
    visiting.delete(slug);
    done.add(slug);
  };
  for (const slug of [...bySlug.keys()].sort()) walkTaskDeps(slug, []);
  return findings;
}

export function validateTaskGraph(
  tasks: TaskFile[],
  opts: { status?: ReadonlyMap<string, TaskStatus> } = {},
): string[] {
  const findings: string[] = [];
  const bySlug = new Map<string, TaskFile>();
  for (const task of tasks) {
    findings.push(...taskFieldFindings(task, bySlug));
  }
  for (const task of tasks) {
    findings.push(
      ...depFindings(task, bySlug),
      ...baseFindings(task, bySlug, opts.status),
    );
  }
  if (opts.status) findings.push(...deadDepFindings(tasks, opts.status));
  findings.push(...cycleFindings(bySlug));
  return [...new Set(findings)];
}

/**
 * Flow existence against the merged process config. Same `flow "x" is not
 * configured` text the dispatcher parks on; `factory validate` calls this so
 * one definition rejects unknown flows.
 */
export function validateTaskFlows(
  tasks: TaskFile[],
  flows: Record<string, FlowDefinition>,
): string[] {
  const findings: string[] = [];
  for (const task of tasks) {
    if (!Object.hasOwn(flows, task.flow)) {
      findings.push(
        `task "${task.slug}" uses flow "${task.flow}": flow "${task.flow}" is not configured`,
      );
    }
  }
  return findings;
}
