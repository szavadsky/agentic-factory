import { z } from "zod";
import { isJsonObject } from "../core/json.js";
import { milestoneMembers } from "./derive/shared.js";
import { parseRecord } from "./findings.js";
import {
  cycleFindings,
  deadDepFindings,
  deferredDepFindings,
  deferredSlugs,
  depFindings,
} from "./task-deps.js";
import { fixesSchema } from "./task-fixes.js";
import { splitTaskFrontmatter } from "./task-frontmatter.js";

export { renderTaskFile } from "./task-render.js";

import type {
  FlowDefinition,
  State,
  TaskFile,
  TaskKind,
  TaskStatus,
  TaskTypeDefinition,
} from "./types.js";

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
 * Field descriptions live in `prompts/include/fields/task/`.
 */
export const taskFrontmatterSchema = z
  .object({
    slug: z.string().min(1),
    title: z.string().trim().min(1),
    type: z.string().min(1).optional(),
    kind: z.enum(["task", "spike", "development"]).optional(),
    flow: z.string().min(1).optional(),
    deps: z.array(z.string()).default([]),
    relatedIntentSlugs: z.array(z.string().trim().min(1)).default([]),
    epic: z.string().min(1).optional(),
    order: z.number().finite().optional(),
    tier: z.string().min(1).optional(),
    revision: z.number().int().nonnegative().optional(),
    base: z.string().min(1).optional(),
    replaces: z.array(z.string().trim().min(1).regex(/\S/)).optional(),
    milestone: z.string().min(1).optional(),
    concerns: z.array(z.string().trim().min(1)).optional(),
    source: z.string().default(""),
    design: z.array(z.string().trim().min(1)).default([]),
    envNotes: z.array(z.string().trim().min(1)).optional(),
    repairTurns: z.number().int().nonnegative().optional(),
    turnMinutes: z.number().finite().positive().optional(),
    advisory: z.boolean().optional(),
    fixes: fixesSchema,
    simpleUpscope: z.boolean().optional(),
    onHold: z.string().trim().min(1).optional(),
    deferred: z.string().trim().min(1).optional(),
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
 * Type wording per frontmatter field; `kind` and `title` have their own
 * sentences in `frontmatterIssue`. A test lints it against the schema shape.
 */
export const frontmatterTypeWording: Record<string, string> = {
  slug: "a non-empty string",
  type: "a non-empty string",
  flow: "a non-empty string",
  deps: "a list of strings",
  relatedIntentSlugs: "a list of non-empty strings",
  tier: "a non-empty string",
  revision: "a non-negative integer",
  base: "a non-empty string",
  replaces: "a list of non-empty strings",
  epic: "a non-empty string",
  order: "a finite number",
  concerns: "a list of non-empty strings",
  fixes: "a list of non-empty strings",
  milestone: "a non-empty string",
  source: "a string",
  design: "a list of non-empty strings",
  envNotes: "a list of non-empty strings",
  repairTurns: "a non-negative integer",
  turnMinutes: "a positive number",
  advisory: "a boolean",
  simpleUpscope: "a boolean",
  onHold: "a non-empty string",
  deferred: "a non-empty string",
};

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
  return frontmatterTypeWording[field]
    ? `frontmatter "${field}" must be ${frontmatterTypeWording[field]}`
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
      if (!isJsonObject(raw)) {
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
      : data.flow !== undefined
        ? {
            kind: (data.kind === "spike" ? "spike" : "development") as TaskKind,
            flow: data.flow,
            nogit: false,
          }
        : (() => {
            throw new TaskFileError(
              `task "${fileSlug}" names no type and no flow: name a configured type or flow`,
              "malformed",
            );
          })();
  return {
    ...data,
    ...resolved,
    revision: data.revision ?? 0,
    body: sections.body.trim(),
  };
}

export function tryParseTaskFile(
  text: string | undefined,
  slug: string,
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
): TaskFile | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    return parseTaskFile(text, slug, taskTypes);
  } catch {
    return undefined;
  }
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

/**
 * The one base-eligibility definition the task graph and dispatch share: a
 * live continuation is dispatchable only from a parked base.
 */
export function baseFinding(
  slug: string,
  base: string | undefined,
  known: { has(slug: string): boolean },
  status: ReadonlyMap<string, TaskStatus> | undefined,
): string | undefined {
  if (base === undefined) return undefined;
  // A terminal continuation is history: its base was cancelled or landed
  // afterwards and no PM turn can change that edge.
  if (status && !isLive(status.get(slug))) return undefined;
  const baseStatus = status?.get(base);
  if (baseStatus === "parked") return undefined;
  if (
    baseStatus === "merged" ||
    baseStatus === "finished" ||
    baseStatus === "cancelled"
  ) {
    return `task "${slug}" continues "${base}", which is ${baseStatus}`;
  }
  if (!known.has(base)) {
    return `task "${slug}" continues missing task "${base}"`;
  }
  if (status !== undefined) {
    return `task "${slug}" continues "${base}", which is not parked`;
  }
  return undefined;
}

/** Findings for one task's base edge, given the other tasks' statuses. */
function baseFindings(
  task: TaskFile,
  bySlug: ReadonlyMap<string, TaskFile>,
  status: ReadonlyMap<string, TaskStatus> | undefined,
): string[] {
  const finding = baseFinding(task.slug, task.base, bySlug, status);
  return finding === undefined ? [] : [finding];
}

export function validateTaskGraph(
  tasks: TaskFile[],
  opts: {
    status?: ReadonlyMap<string, TaskStatus>;
    /** Terminal evidence: deps and bases are history, so only fields are checked. */
    archived?: boolean;
    deferred?: ReadonlySet<string>;
    state?: Pick<State, "tasks">;
  } = {},
): string[] {
  const findings: string[] = [];
  const bySlug = new Map<string, TaskFile>();
  for (const task of tasks) {
    findings.push(...taskFieldFindings(task, bySlug));
  }
  if (opts.archived) return [...new Set(findings)];
  const milestones = milestoneMembers(tasks);
  for (const task of tasks) {
    findings.push(
      ...depFindings(task, bySlug, milestones),
      ...baseFindings(task, bySlug, opts.status),
    );
  }
  if (opts.status) {
    const status = opts.status;
    findings.push(...deadDepFindings(tasks, status));
    const deferred =
      opts.deferred ??
      (opts.state !== undefined
        ? deferredSlugs(tasks, opts.state)
        : new Set(
            tasks
              .filter(
                (task) =>
                  task.deferred !== undefined &&
                  task.onHold === undefined &&
                  (status.get(task.slug) === undefined ||
                    status.get(task.slug) === "pending"),
              )
              .map((task) => task.slug),
          ));
    findings.push(...deferredDepFindings(tasks, status, deferred));
  }
  findings.push(...cycleFindings(bySlug, milestones));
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

/** The frozen set: reconcile restores these and the PM may not edit them. */
export function isFrozenStatus(status: TaskStatus | "new"): boolean {
  return status === "merged" || status === "finished";
}
