/**
 * Design selectors: the plan text a task carries verbatim. A selector names a
 * heading, optionally with `#Lstart-Lend` lines of that heading's section (the
 * heading line is L1); the kernel extracts the text under one fixed heading.
 * Resolution is exact: a renamed heading is a finding, never a paraphrase.
 */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { type PlanFile, resolvePlan } from "./plan-file.js";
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
 * The task body with the fixed design section replaced. The section is always
 * kernel-written and always last; the PM's own note before it is kept as is.
 */
export function carryDesign(body: string, extracted: string): string {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === DESIGN_HEADING);
  const note = (start === -1 ? body : lines.slice(0, start).join("\n")).trim();
  if (extracted === "") return note;
  return note === ""
    ? `${DESIGN_HEADING}\n\n${extracted}`
    : `${note}\n\n${DESIGN_HEADING}\n\n${extracted}`;
}

/** The raw task text with only its body replaced; frontmatter bytes stay intact. */
export function replaceTaskBody(text: string, body: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (frontmatter === null) return text;
  return `${frontmatter[0]}\n${body.trim()}\n`;
}

/**
 * `factory validate`'s design check: every parsed task's selectors against the
 * plan beside its tasks directory. Findings carry the task slug; the caller
 * prefixes the directory.
 */
export async function designFileFindings(
  tasks: readonly TaskFile[],
  tasksDir: string,
): Promise<string[]> {
  const goalDir = path.dirname(tasksDir);
  const plans = new Map<string, string | null>();
  const findings: string[] = [];
  for (const task of tasks) {
    if (!task.design?.length) continue;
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
