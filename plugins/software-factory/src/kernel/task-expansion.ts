/**
 * Task text expansion: the kernel writes the plan text selected by `design`
 * and the canonical section of each cited concern into a task body when the
 * file is new or its `design`, `concerns` or `revision` changed this turn.
 * Otherwise those sections stay as they are, also when an edit drops them.
 */

import type { StepEnv } from "./acceptance/types.js";
import { presentedText } from "./agent/launch-folder-records.js";
import {
  collapseWhitespace,
  concernFoldSection,
  concernTexts,
  FOLD_HEADING,
} from "./pm/concern-fold.js";
import {
  carryDesign,
  DESIGN_HEADING,
  designPlanFor,
  replaceTaskBody,
  resolveDesign,
} from "./task-design.js";
import { parseTaskFile, tryParseTaskFile } from "./tasks.js";
import type { State, TaskFile } from "./types.js";

function sameList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function revisionOf(task: TaskFile): number {
  return task.revision ?? 0;
}

function designChanged(task: TaskFile, before: TaskFile): boolean {
  return (
    revisionOf(task) !== revisionOf(before) ||
    !sameList(task.design, before.design)
  );
}

function concernsChanged(task: TaskFile, before: TaskFile): boolean {
  return (
    revisionOf(task) !== revisionOf(before) ||
    !sameList(task.concerns, before.concerns)
  );
}

function planRelFor(task: TaskFile): string {
  return task.epic === undefined ? "plan.md" : `epics/${task.epic}.md`;
}

function expandDesign(
  task: TaskFile,
  body: string,
  plan: string | null,
): { body: string; findings: string[] } {
  const findings: string[] = [];
  const resolved = resolveDesign(task, plan, planRelFor(task));
  if (!resolved.ok) {
    findings.push(...resolved.findings);
    return { body, findings };
  }
  const carried = carryDesign(body, resolved.text);
  if (!carried.ok) {
    findings.push(
      `task "${task.slug}" design refresh skipped: ${carried.reason}`,
    );
    return { body, findings };
  }
  return { body: carried.text, findings };
}

function appendConcerns(
  body: string,
  task: TaskFile,
  concerns: ReadonlyMap<string, string>,
): string {
  let result = body;
  for (const id of task.concerns ?? []) {
    const text = concerns.get(id);
    if (text === undefined || text.trim() === "") continue;
    if (collapseWhitespace(result).includes(collapseWhitespace(text))) {
      continue;
    }
    const section = concernFoldSection(id, text);
    result =
      result.trim() === "" ? section : `${result.trimEnd()}\n\n${section}`;
  }
  return result;
}

/** The sections the kernel wrote into a body, by heading. */
function kernelSections(body: string): Map<string, string> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of body.split(/\r?\n/)) {
    const heading = line.trim();
    if (heading === DESIGN_HEADING || FOLD_HEADING.test(heading)) {
      current = [];
      sections.set(heading, current);
    }
    current?.push(line);
  }
  return new Map(
    [...sections].map(([heading, lines]) => [heading, lines.join("\n").trim()]),
  );
}

/**
 * Puts back the sections an edit left out while the task still names their
 * sources: nothing else would write that text again.
 */
function restoreSections(task: TaskFile, body: string, before: string): string {
  const kept = kernelSections(body);
  const lost = [...kernelSections(before)].filter(([heading]) =>
    heading === DESIGN_HEADING
      ? !kept.has(heading) && (task.design?.length ?? 0) > 0
      : !kept.has(heading) &&
        task.concerns?.some((id) => heading.endsWith(` ${id}`)),
  );
  if (lost.length === 0) return body;
  return [body.trim(), ...lost.map(([, section]) => section)].join("\n\n");
}

/**
 * Expands one task body: the selected plan text when the design references or
 * revision changed (or the file is new), then a canonical section for each
 * cited concern whose text the body does not carry yet; what the kernel wrote
 * before stays. `before` absent means a new file; `concerns` maps known concern
 * ids to their text.
 */
export function expandTask(opts: {
  task: TaskFile;
  before?: TaskFile;
  plan: string | null;
  concerns: ReadonlyMap<string, string>;
}): { body: string; findings: string[] } {
  const { task, before, plan, concerns } = opts;
  const findings: string[] = [];
  let body = task.body;
  if (before === undefined || designChanged(task, before)) {
    const expanded = expandDesign(task, body, plan);
    body = expanded.body;
    findings.push(...expanded.findings);
  }
  if (before === undefined || concernsChanged(task, before)) {
    body = appendConcerns(body, task, concerns);
  }
  if (before !== undefined) body = restoreSections(task, body, before.body);
  return { body, findings };
}

function parseOpenTasks(
  texts: Map<string, string>,
  taskTypes: StepEnv["configs"]["process"]["taskTypes"],
  state: State,
): { slug: string; text: string; task: TaskFile }[] {
  const parsed: { slug: string; text: string; task: TaskFile }[] = [];
  for (const [slug, text] of [...texts.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let task: TaskFile;
    try {
      task = parseTaskFile(text, slug, taskTypes);
    } catch {
      continue;
    }
    const status = state.tasks[slug]?.status;
    if (status === "merged" || status === "finished" || status === "cancelled")
      continue;
    parsed.push({ slug, text, task });
  }
  return parsed;
}

/** A concern's text as the PM reads it: without the records root, where one is known. */
export function concernPresenter({
  configs,
  paths: { recordsRoot },
}: StepEnv): (text: string) => string {
  return recordsRoot === undefined
    ? (text) => text
    : presentedText({ configs, paths: { recordsRoot } }, "pm");
}

async function planTextFor(
  runtime: StepEnv,
  plans: Map<string, string | null>,
  task: TaskFile,
): Promise<string | null> {
  if ((task.design?.length ?? 0) === 0) return null;
  const planFile = designPlanFor(runtime.store.goalDir, task);
  if (!plans.has(planFile.rel)) {
    plans.set(planFile.rel, await runtime.store.plans.read(planFile.scope));
  }
  return plans.get(planFile.rel) ?? null;
}

/**
 * Expands every open task file that is new or changed this turn, writing the
 * expanded body back when it differs. `before` is the turn's task-text
 * snapshot.
 */
export async function expandTaskFiles(
  runtime: StepEnv,
  state: State,
  before: Map<string, string>,
): Promise<string[]> {
  const taskTypes = runtime.configs.process.taskTypes;
  const parsed = parseOpenTasks(
    await runtime.store.tasks.texts(),
    taskTypes,
    state,
  );
  if (parsed.length === 0) return [];
  const cited = new Set(parsed.flatMap(({ task }) => task.concerns ?? []));
  const concerns =
    cited.size === 0
      ? new Map<string, string>()
      : concernTexts(
          await runtime.store.listRecords(),
          cited,
          concernPresenter(runtime),
        );
  const plans = new Map<string, string | null>();
  const findings: string[] = [];
  for (const { slug, text, task } of parsed) {
    const beforeText = before.get(slug);
    if (beforeText === text) continue;
    const beforeTask =
      beforeText === undefined
        ? undefined
        : tryParseTaskFile(beforeText, slug, taskTypes);
    const designExpands =
      beforeTask === undefined || designChanged(task, beforeTask);
    const plan = designExpands ? await planTextFor(runtime, plans, task) : null;
    const expanded = expandTask({
      task,
      ...(beforeTask === undefined ? {} : { before: beforeTask }),
      plan,
      concerns,
    });
    findings.push(...expanded.findings);
    if (expanded.body === task.body) continue;
    await runtime.store.tasks.writeText(
      slug,
      replaceTaskBody(text, expanded.body),
    );
  }
  return findings;
}
