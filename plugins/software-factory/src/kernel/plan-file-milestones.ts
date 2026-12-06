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
  "done",
  "direction",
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

interface MilestoneScanCallbacks {
  onMilestone?: (slug: string, title: string, line: number) => void;
  onH1OrH2End?: () => void;
  onLimit: (milestone: string, value: string, line: number) => void;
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
    callbacks.onLimit(milestone, (limit[1] ?? "").trim(), index + 1);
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
      if (activeSlug === undefined || value === "") return;
      const entry = milestones.get(activeSlug);
      if (!entry) return;
      (entry.after as string[]).push(
        ...value
          .split(/[\s,]+/u)
          .map((slug) => slug.replace(/`/gu, ""))
          .filter((slug) => slug !== ""),
      );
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
