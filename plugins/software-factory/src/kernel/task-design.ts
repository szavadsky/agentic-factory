/**
 * Design selectors: the plan text a task carries verbatim. A selector names a
 * heading, optionally with `#Lstart-Lend` lines of that heading's section (the
 * heading line is L1); the kernel extracts the text under one fixed heading.
 * Resolution is exact: a renamed heading is a finding, never a paraphrase.
 */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { ARCHIVE_TASKS_REL } from "./context-archive.js";
import { terminalFactFromRecords } from "./derive-task-facts.js";
import { type PlanFile, resolvePlan } from "./plan-file.js";
import { STATUS_REL_PATH } from "./status.js";
import { createFolderStore } from "./store.js";
import type { TaskFile } from "./types.js";

/** Where the kernel writes the extracted plan text in a task body. */
export const DESIGN_HEADING = "## Design (from the plan)";

interface ParsedSelector {
  anchor: string;
  start?: number;
  end?: number;
}

type DesignSelection =
  | { ok: true; text: string }
  | { ok: false; findings: string[] };

/** The heading text with its leading `#` marks removed, so both forms match. */
function normalizeAnchor(text: string): string {
  return text
    .trim()
    .replace(/^#+\s*/, "")
    .trim();
}

/** `<anchor>` or `<anchor>#L<start>-L<end>`; the range is relative to the heading line. */
function parseSelector(raw: string): ParsedSelector | { error: string } {
  const range = /#L(\d+)-L(\d+)$/.exec(raw);
  const anchor = normalizeAnchor(
    range === null ? raw : raw.slice(0, range.index),
  );
  if (anchor === "") return { error: "it names no heading" };
  if (range === null) return { anchor };
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (start < 1) return { error: "the line range starts below L1" };
  if (end < start) return { error: "the line range ends before it starts" };
  return { anchor, start, end };
}

/** The first heading whose text is exactly the anchor, and its section end (exclusive). */
function findHeading(
  lines: readonly string[],
  anchor: string,
): { index: number; end: number } | undefined {
  for (const [index, line] of lines.entries()) {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!match || normalizeAnchor(match[2] ?? "") !== anchor) continue;
    const level = match[1]!.length;
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const heading = /^(#{1,6})\s+/.exec(lines[next]!);
      if (heading && heading[1]!.length <= level) {
        end = next;
        break;
      }
    }
    return { index, end };
  }
  return undefined;
}

/**
 * The plan a task's selectors resolve against: its epic's plan, or the goal
 * plan for goal-level work.
 */
export function designPlanFor(
  goalDir: string,
  task: Pick<TaskFile, "epic">,
): PlanFile {
  return resolvePlan(
    goalDir,
    task.epic === undefined
      ? { kind: "goal" }
      : { kind: "epic", epic: task.epic },
  );
}

/**
 * The selected plan text for one task, or every selector that resolves to
 * nothing. A partial selection is never returned: the task either carries all
 * of its design or the derive turn fails.
 */
export function resolveDesign(
  task: Pick<TaskFile, "slug" | "design">,
  planText: string | null,
  planRel: string,
): DesignSelection {
  const selectors = task.design ?? [];
  if (selectors.length === 0) return { ok: true, text: "" };
  if (planText === null) {
    return {
      ok: false,
      findings: selectors.map(
        (selector) =>
          `task "${task.slug}" design selector "${selector}" cannot resolve: ${planRel} is missing`,
      ),
    };
  }
  const lines = planText.split(/\r?\n/);
  const findings: string[] = [];
  const extracted: string[] = [];
  for (const selector of selectors) {
    const parsed = parseSelector(selector);
    if ("error" in parsed) {
      findings.push(
        `task "${task.slug}" design selector "${selector}" is invalid: ${parsed.error}`,
      );
      continue;
    }
    const heading = findHeading(lines, parsed.anchor);
    if (heading === undefined) {
      findings.push(
        `task "${task.slug}" design selector "${selector}" names no heading in ${planRel}`,
      );
      continue;
    }
    // The section includes its heading line; a range is 1-based within it.
    const length = heading.end - heading.index;
    const start = parsed.start ?? 1;
    const end = parsed.end ?? length;
    if (end > length) {
      findings.push(
        `task "${task.slug}" design selector "${selector}" line range is outside ${planRel}'s "${parsed.anchor}" section (L1-L${length})`,
      );
      continue;
    }
    const text = lines
      .slice(heading.index + start - 1, heading.index + end)
      .join("\n")
      .trim();
    if (text === "") {
      findings.push(
        `task "${task.slug}" design selector "${selector}" selects no text`,
      );
      continue;
    }
    extracted.push(text);
  }
  if (findings.length > 0) return { ok: false, findings };
  return { ok: true, text: extracted.join("\n\n") };
}

/**
 * The task body with the fixed design section replaced. The PM note before it
 * stays as is, and PM sections appended after the old design text (a folded
 * concern, say) are kept after the new design block.
 */
export function carryDesign(body: string, extracted: string): string {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === DESIGN_HEADING);
  if (start === -1) {
    const note = body.trim();
    if (extracted === "") return note;
    return note === ""
      ? `${DESIGN_HEADING}\n\n${extracted}`
      : `${note}\n\n${DESIGN_HEADING}\n\n${extracted}`;
  }
  const note = lines.slice(0, start).join("\n").trim();
  if (extracted === "") return note;
  const after = lines.slice(start + 1).join("\n");
  const content = after.replace(/^\s+/, "");
  const foldHeading = /^##\s+(?:Concern|Debt|Debts)\b/;
  let tail = "";
  if (content.startsWith(extracted)) {
    const rest = content.slice(extracted.length);
    const remainder = rest.replace(/^\s+/, "");
    // Only a line-boundary remainder starting with a PM fold heading is an
    // appended section; a shorter prefix leaves old design text, so drop it.
    if (rest !== "" && /^[\r\n]/.test(rest) && foldHeading.test(remainder)) {
      tail = remainder.trim();
    }
  } else {
    const foldStart = lines.findIndex(
      (line, index) => index > start && foldHeading.test(line),
    );
    if (foldStart > start) tail = lines.slice(foldStart).join("\n").trim();
  }
  const design = `${DESIGN_HEADING}\n\n${extracted}`;
  return `${note === "" ? "" : `${note}\n\n`}${design}${tail === "" ? "" : `\n\n${tail}`}`;
}

/** The raw task text with only its body replaced; frontmatter bytes stay intact. */
export function replaceTaskBody(text: string, body: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (frontmatter === null) return text;
  return `${frontmatter[0]}\n${body.trim()}\n`;
}

/**
 * The slugs the goal's status snapshot already settled as merged, finished
 * or cancelled. The snapshot sits beside the tasks directory in every
 * layout, including the split one where records live outside the goal tree.
 * A missing or torn snapshot settles nothing: the check reports what the
 * tasks resolve to, never a crash on a file it does not own.
 */
async function statusTerminalSlugs(goalDir: string): Promise<Set<string>> {
  const settled = new Set<string>();
  let text: string;
  try {
    text = await fs.promises.readFile(
      path.join(goalDir, STATUS_REL_PATH),
      "utf8",
    );
  } catch (err) {
    if (isENOENT(err)) return settled;
    throw err;
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch {
    return settled;
  }
  if (typeof snapshot !== "object" || snapshot === null) return settled;
  const groups: unknown = (snapshot as { tasks?: unknown }).tasks;
  if (typeof groups !== "object" || groups === null) return settled;
  for (const key of ["merged", "finished", "cancelled"]) {
    const rows: unknown = (groups as Record<string, unknown>)[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const slug: unknown = (row as { slug?: unknown }).slug;
      if (typeof slug === "string") settled.add(slug);
    }
  }
  return settled;
}

/**
 * The design-carrying slugs already settled as merged, finished or
 * cancelled. Terminal state comes from the status snapshot beside the tasks
 * directory, which every layout carries, plus co-located records where a
 * goal checkout keeps history beside its tasks.
 */
async function terminalDesignSlugs(
  goalDir: string,
  tasks: readonly TaskFile[],
): Promise<Set<string>> {
  const settled = new Set<string>();
  const designed = tasks.filter((task) => task.design?.length);
  if (designed.length === 0) return settled;
  const slugs = new Set(designed.map((task) => task.slug));
  for (const slug of await statusTerminalSlugs(goalDir)) {
    if (slugs.has(slug)) settled.add(slug);
  }
  const records = await createFolderStore(goalDir, undefined, {}).listRecords();
  if (records.length === 0) return settled;
  for (const task of designed) {
    const fact = terminalFactFromRecords(records, task.slug, task.kind);
    if (
      fact?.status === "merged" ||
      fact?.status === "finished" ||
      fact?.status === "cancelled"
    ) {
      settled.add(task.slug);
    }
  }
  return settled;
}

const ARCHIVE_PARENT = path.posix.dirname(ARCHIVE_TASKS_REL);
const ARCHIVE_LEAF = path.posix.basename(ARCHIVE_TASKS_REL);

/**
 * Resolves a tasks directory to its goal directory and whether it holds
 * archived originals (`<goal>/archive/tasks`). Archive originals are terminal
 * by construction, so design-selector checks against live plans do not apply.
 */
export function tasksGoalDir(tasksDir: string): {
  goalDir: string;
  archived: boolean;
} {
  const normalized = path.normalize(tasksDir);
  const parent = path.dirname(normalized);
  if (
    path.basename(normalized) === ARCHIVE_LEAF &&
    path.basename(parent) === ARCHIVE_PARENT
  ) {
    return { goalDir: path.dirname(parent), archived: true };
  }
  return { goalDir: parent, archived: false };
}

/**
 * `factory validate`'s design check: every open task's selectors against the
 * plan beside its tasks directory. Merged, finished and cancelled tasks are
 * skipped, as the PM's own pass skips them: the PM may not edit them, so a
 * heading renamed after they settled is not their finding. Archived task
 * originals (`<goal>/archive/tasks`) are terminal by construction and yield no
 * design-selector findings, while schema validation still runs on them.
 * Terminal state for live tasks comes from the status snapshot beside the
 * tasks directory, plus co-located records where a checkout keeps them; without
 * either every selector resolves. Findings carry the task slug; the caller
 * prefixes the directory.
 */
export async function designFileFindings(
  tasks: readonly TaskFile[],
  tasksDir: string,
): Promise<string[]> {
  const { goalDir, archived } = tasksGoalDir(tasksDir);
  if (archived) return [];
  const terminal = await terminalDesignSlugs(goalDir, tasks);
  const plans = new Map<string, string | null>();
  const findings: string[] = [];
  for (const task of tasks) {
    if (!task.design?.length) continue;
    if (terminal.has(task.slug)) continue;
    const plan = designPlanFor(goalDir, task);
    let planText = plans.get(plan.rel);
    if (planText === undefined) {
      planText = await fs.promises.readFile(plan.path, "utf8").catch((err) => {
        if (isENOENT(err)) return null;
        throw err;
      });
      plans.set(plan.rel, planText);
    }
    const resolved = resolveDesign(task, planText, plan.rel);
    if (!resolved.ok) findings.push(...resolved.findings);
  }
  return findings;
}
