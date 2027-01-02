/** Delivery items of one execution review: build, first problem, expand. */

import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../core/text.js";
import type { StepEnv } from "./acceptance/types.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import type {
  ReviewCheck,
  ReviewDecision,
  ReviewItem,
} from "./execution-review-types.js";
import { concernTexts } from "./pm/concern-fold.js";
import { designPlanFor, replaceTaskBody } from "./task-design.js";
import { concernPresenter, expandTask } from "./task-expansion.js";
import { parseTaskFile, TaskFileError } from "./tasks.js";
import type { ExecutionReview, TaskFile } from "./types.js";
import { normalizeSlug } from "./types.js";

export function readDeliveredFiles(queueDir: string): Map<string, string> {
  const files = new Map<string, string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(queueDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return files;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const slug = entry.name.slice(0, -".md".length);
    files.set(slug, fs.readFileSync(path.join(queueDir, entry.name), "utf8"));
  }
  return files;
}

function liveTask(
  text: string | undefined,
  slug: string,
  taskTypes: StepEnv["configs"]["process"]["taskTypes"],
): TaskFile | undefined {
  if (text === undefined) return undefined;
  try {
    return parseTaskFile(text, slug, taskTypes);
  } catch {
    return undefined;
  }
}

export function buildItems(
  env: StepEnv,
  check: ReviewCheck,
  review: ExecutionReview,
): Map<string, ReviewItem> {
  const taskTypes = env.configs.process.taskTypes;
  const decisions = new Map<
    string,
    { count: number; decision: ReviewDecision; index: number }
  >();
  for (const [index, raw] of review.decisions.entries()) {
    const slug = normalizeSlug(raw.slug);
    const cur = decisions.get(slug);
    decisions.set(slug, {
      count: (cur?.count ?? 0) + 1,
      decision: cur?.decision ?? raw,
      index: cur?.index ?? index,
    });
  }
  const items = new Map<string, ReviewItem>();
  const itemFor = (slug: string): ReviewItem => {
    const existing = items.get(slug);
    if (existing) return existing;
    const info = decisions.get(slug);
    const item: ReviewItem = {
      slug,
      before: liveTask(check.taskTexts.get(slug), slug, taskTypes),
      decisionCount: info?.count ?? 0,
      rejected: false,
    };
    if (info !== undefined) {
      item.decision = info.decision;
      item.decisionIndex = info.index;
    }
    items.set(slug, item);
    return item;
  };
  for (const [slug, text] of readDeliveredFiles(check.queueDir)) {
    const item = itemFor(slug);
    item.text = text;
    try {
      item.task = parseTaskFile(text, slug, taskTypes);
    } catch (err) {
      item.parseError =
        err instanceof TaskFileError ? err.message : errorMessage(err);
    }
  }
  for (const slug of decisions.keys()) itemFor(slug);
  return items;
}

function notChangeable(
  slug: string,
  task: TaskFile,
  check: ReviewCheck,
): string | undefined {
  const at = check.state.tasks[slug];
  if (task.deferred !== undefined)
    return `task "${slug}" is deferred; only the architect brings it back or retires it`;
  if (task.type === CICD_REPAIR_TYPE)
    return `task "${slug}" is kernel-owned; the tech lead changes only tasks it does not own`;
  if (at?.started === true || at?.status === "running")
    return `task "${slug}" has started; the tech lead changes only tasks that have not`;
  if (at !== undefined && at.status !== "pending" && at.status !== "ready")
    return `task "${slug}" has ended; the tech lead changes only tasks that have not`;
  return undefined;
}

function cancelProblem(
  item: ReviewItem,
  check: ReviewCheck,
): string | undefined {
  const decision = item.decision;
  if (decision === undefined) return undefined;
  if (item.text === undefined) {
    if (decision.decision !== "cancel")
      return `decision for "${item.slug}" names no delivered task file; remove it`;
    if (item.before === undefined)
      return `cancel decision for "${item.slug}" names no live task file`;
    return notChangeable(item.slug, item.before, check);
  }
  if (decision.decision === "cancel")
    return `task "${item.slug}" was delivered with decision cancel; cancel takes no task file`;
  return undefined;
}

function existingTaskProblem(
  item: ReviewItem,
  check: ReviewCheck,
): string | undefined {
  if (item.before === undefined)
    return `task "${item.slug}" is unreadable and cannot be changed`;
  const blocked = notChangeable(item.slug, item.before, check);
  if (blocked !== undefined) return blocked;
  if (item.decision?.decision === "add")
    return `existing task "${item.slug}" has decision add; use first, change, hold or release`;
  return undefined;
}

function newTaskProblem(
  item: ReviewItem,
  check: ReviewCheck,
): string | undefined {
  if (check.state.tasks[item.slug] !== undefined)
    return `new task "${item.slug}" reuses a slug that already names a task; a new task needs a fresh slug`;
  if (item.task?.source !== `tech-lead: ${check.iteration}`)
    return `new task "${item.slug}" must carry source "tech-lead: ${check.iteration}"`;
  if (item.decision?.decision !== "add")
    return `new task "${item.slug}" has decision "${item.decision?.decision ?? ""}"; a new task takes add`;
  return undefined;
}

/** The first problem with one delivered task/decision item, if any. */
export function itemProblem(
  item: ReviewItem,
  check: ReviewCheck,
  liveTexts: ReadonlyMap<string, string>,
): string | undefined {
  if (item.parseError !== undefined) return item.parseError;
  if (item.decisionCount === 0)
    return `task "${item.slug}" was delivered without a decision; add one decision for every delivered file`;
  if (item.decisionCount > 1)
    return `task "${item.slug}" has more than one decision; one decision per delivered task`;
  const cancel = cancelProblem(item, check);
  if (cancel !== undefined || item.text === undefined) return cancel;
  if (item.task?.type === CICD_REPAIR_TYPE)
    return `task "${item.slug}" may not use the kernel-owned type ${CICD_REPAIR_TYPE}`;
  if (item.task?.deferred !== undefined)
    return `task "${item.slug}" sets deferred, which only the architect does; propose it in onHold`;
  if (liveTexts.has(item.slug)) return existingTaskProblem(item, check);
  return newTaskProblem(item, check);
}

/** Expand accepted task text in memory, returning any design or concern findings. */
export async function expandItem(
  env: StepEnv,
  item: ReviewItem,
): Promise<string[]> {
  if (item.task === undefined || item.text === undefined) return [];
  const task = item.task;
  const before = item.before;
  const plan = task.design?.length
    ? await env.store.plans.read(designPlanFor(env.store.goalDir, task).scope)
    : null;
  const cited = new Set(task.concerns ?? []);
  const concerns = concernTexts(
    await env.store.listRecords(),
    cited,
    concernPresenter(env),
  );
  const expanded = expandTask({
    task,
    ...(before ? { before } : {}),
    plan,
    concerns,
  });
  if (expanded.findings.length > 0) return expanded.findings;
  if (expanded.body !== task.body)
    item.text = replaceTaskBody(item.text, expanded.body);
  return [];
}
