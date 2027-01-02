import type { PlanMilestone } from "./plan-file-types.js";

/**
 * A top-level task bullet: `- slug — …`, `- \`slug\` — …` or
 * `- \`slug\` (type) — …`; the em dash is the plan's. Group 1 is the bare slug.
 */
export const TASK_BULLET = /^-\s+`?([^\s`]+)`?(?:\s+\([^()\n]*\))?\s+—/u;

export const HEADING_LINE = /^#{1,6}\s+(.+)$/;

/**
 * The line keys a milestone section's body carries. The architect prompt
 * renders them from here, so the kernel and the prompt name one vocabulary.
 */
export const MILESTONE_FIELDS = [
  "serves",
  "done",
  "direction",
  "outline",
  "known issues",
  "options",
  "limits",
  "after",
] as const;

/** A milestone heading: `## <slug> — <title>`; the em dash is the plan's. */
const MILESTONE_HEADING = /^##\s+`?([a-z0-9][a-z0-9-]*)`?\s+—\s*(\S.*?)\s*$/u;

const FENCE_LINE = /^\s*(`{3,}|~{3,})/;
const LIMIT_LINE = /^\s*(?:[-*+]\s+)?`?limits:`?\s*(.*)$/iu;
/** A milestone's own top-level `after: <milestone>…` line; bullet sub-lines are indented. */
const AFTER_LINE = /^(?:[-*+]\s+)?`?after:`?\s*(.*)$/iu;
const LIMIT_WITH_REASON = /^\S.*?\s+—\s*\S/u;

function toggleFence(
  line: string,
  fence: string | null,
): { fence: string | null; isFence: boolean } {
  const match = FENCE_LINE.exec(line);
  if (!match) return { fence, isFence: false };
  const marker = match[1]?.[0] ?? null;
  if (fence === null) return { fence: marker, isFence: true };
  return { fence: marker === fence ? null : fence, isFence: true };
}

function parseAfterSlugs(value: string): string[] {
  if (value === "") return [];
  return value
    .split(/[\s,]+/u)
    .map((slug) => slug.replace(/`/gu, ""))
    .filter((slug) => slug !== "");
}

interface MilestoneScanCallbacks {
  onMilestone?: (slug: string, title: string, line: number) => void;
  onH1OrH2End?: () => void;
  onLimit?: (milestone: string, value: string, line: number) => void;
  onAfter?: (milestone: string, value: string, line: number) => void;
}

/**
 * Fires onLimit/onAfter for a milestone body line; true when the line is consumed.
 */
function scanKeyLine(
  line: string,
  milestone: string,
  index: number,
  callbacks: MilestoneScanCallbacks,
): boolean {
  const limit = LIMIT_LINE.exec(line);
  if (limit) {
    callbacks.onLimit?.(milestone, (limit[1] ?? "").trim(), index + 1);
    return true;
  }
  const after = AFTER_LINE.exec(line);
  if (after) {
    callbacks.onAfter?.(milestone, (after[1] ?? "").trim(), index + 1);
    return true;
  }
  return false;
}

/**
 * Walks a plan's milestone bodies outside code fences and task bullets,
 * firing callbacks for milestone headings and their `limits:` lines.
 */
function scanMilestoneBodies(
  text: string,
  callbacks: MilestoneScanCallbacks,
): void {
  let fence: string | null = null;
  let milestone: string | undefined;
  let inTaskBullet = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const toggled = toggleFence(line, fence);
    fence = toggled.fence;
    if (toggled.isFence || fence !== null) continue;
    if (HEADING_LINE.test(line)) {
      inTaskBullet = false;
      if (/^#{1,2}\s/.test(line)) {
        const heading = MILESTONE_HEADING.exec(line);
        milestone = heading?.[1];
        if (heading) {
          callbacks.onMilestone?.(heading[1]!, heading[2]!, index + 1);
        } else {
          callbacks.onH1OrH2End?.();
        }
      }
      continue;
    }
    if (milestone === undefined) continue;
    if (inTaskBullet && (line.trim() === "" || /^\s+\S/u.test(line))) {
      continue;
    }
    inTaskBullet = false;
    if (scanKeyLine(line, milestone, index, callbacks)) continue;
    inTaskBullet = TASK_BULLET.test(line);
  }
}

/**
 * The milestone sections one plan carries, by slug, along with any `limits:`
 * lines in their body. A milestone is a level-2 heading `## <slug> — <title>`;
 * any other heading, and a bullet outside every milestone, names none, so a
 * bullet-only plan has no milestones.
 */
export function planMilestones(text: string): Map<string, PlanMilestone> {
  const milestones = new Map<string, PlanMilestone>();
  let activeSlug: string | undefined;
  scanMilestoneBodies(text, {
    onMilestone(slug, title, line) {
      if (milestones.has(slug)) {
        activeSlug = undefined;
        return;
      }
      milestones.set(slug, { slug, title, line, after: [] });
      activeSlug = slug;
    },
    onH1OrH2End() {
      activeSlug = undefined;
    },
    onAfter(_milestone, value) {
      if (activeSlug === undefined) return;
      const slugs = parseAfterSlugs(value);
      if (slugs.length === 0) return;
      const entry = milestones.get(activeSlug);
      if (!entry) return;
      (entry.after as string[]).push(...slugs);
    },
    onLimit(_milestone, value) {
      if (activeSlug === undefined || value === "") return;
      const entry = milestones.get(activeSlug);
      if (!entry) return;
      if (entry.limits) entry.limits.push(value);
      else entry.limits = [value];
    },
  });
  return milestones;
}

/**
 * Findings for milestone `limits:` entries that lack a `— <reason>`. Only
 * milestone body lines outside code fences and task bullets are checked;
 * judging whether a present reason is strong enough stays the plan reviewer's.
 */
export function milestoneLimitFindings(
  text: string,
  planName = "plan.md",
): string[] {
  const findings: string[] = [];
  scanMilestoneBodies(text, {
    onLimit(milestone, value, line) {
      if (!LIMIT_WITH_REASON.test(value)) {
        findings.push(
          `${planName}:${line}: milestone "${milestone}" \`limits:\` entry has no \`— <reason>\``,
        );
      }
    },
  });
  return findings;
}

/**
 * Findings for milestone `after:` entries that name a milestone not in the
 * same plan. Only milestone body lines outside code fences and task bullets
 * are checked; target slugs are plan-local.
 */
export function milestoneAfterFindings(
  text: string,
  planName = "plan.md",
): string[] {
  const known = new Set<string>();
  const refs: { milestone: string; target: string; line: number }[] = [];
  scanMilestoneBodies(text, {
    onMilestone(slug) {
      known.add(slug);
    },
    onAfter(milestone, value, line) {
      for (const target of parseAfterSlugs(value)) {
        refs.push({ milestone, target, line });
      }
    },
  });
  const findings: string[] = [];
  for (const { milestone, target, line } of refs) {
    if (!known.has(target)) {
      findings.push(
        `${planName}:${line}: milestone "${milestone}" \`after:\` names unknown milestone "${target}"`,
      );
    }
  }
  return findings;
}

interface MilestoneTextState {
  sections: Map<string, { text: string; line: number }>;
  open?: { slug: string; line: number; lines: string[] } | undefined;
  inTaskBullet: boolean;
  fence: string | null;
}

function finalizeMilestoneText(state: MilestoneTextState): void {
  if (state.open && !state.sections.has(state.open.slug)) {
    state.sections.set(state.open.slug, {
      text: state.open.lines.join("\n"),
      line: state.open.line,
    });
  }
}

function stepMilestoneTextLine(
  state: MilestoneTextState,
  line: string,
  index: number,
): void {
  const toggled = toggleFence(line, state.fence);
  state.fence = toggled.fence;
  if (toggled.isFence || state.fence !== null) return;
  if (/^#{1,2}\s/.test(line)) {
    finalizeMilestoneText(state);
    state.open = undefined;
    state.inTaskBullet = false;
    const match = MILESTONE_HEADING.exec(line);
    if (match && !state.sections.has(match[1]!)) {
      state.open = { slug: match[1]!, line: index + 1, lines: [line] };
    }
    return;
  }
  if (state.inTaskBullet) {
    if (line.trim() === "" || /^\s+\S/u.test(line)) return;
    state.inTaskBullet = false;
  }
  if (TASK_BULLET.test(line)) {
    state.inTaskBullet = true;
    return;
  }
  if (line.trim() === "") return;
  if (state.open) state.open.lines.push(line);
}

/**
 * The full text of each milestone section, keyed by slug. A level-1/2 heading
 * closes the current section and opens a new one only when it matches
 * MILESTONE_HEADING (first heading per slug wins). Lines inside a task bullet
 * and blank lines are skipped; fenced lines are skipped from section detection
 * and text; every other line is appended. Each value joins the heading line and
 * kept body lines with "\n", with `line` the 1-based heading line.
 */
export function planMilestoneTexts(
  text: string,
): Map<string, { text: string; line: number }> {
  const state: MilestoneTextState = {
    sections: new Map<string, { text: string; line: number }>(),
    open: undefined,
    inTaskBullet: false,
    fence: null,
  };
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    stepMilestoneTextLine(state, line, index);
  }
  finalizeMilestoneText(state);
  return state.sections;
}
