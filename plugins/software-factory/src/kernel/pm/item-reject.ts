/**
 * Per-item rejection attribution and targeted rollback for PM derive turns:
 * an invalid task edit returns by itself with its finding while valid edits
 * stand, and a sound task depending on a rejected task waits rather than failing.
 */

import type {
  KernelRuntime,
  PmItemDecision,
  StepRecord,
  TaskFile,
} from "../types.js";
import type { ItemRejectionPartition } from "./item-reject-types.js";
import { findingKey, restoreTasks } from "./reconcile.js";

/** Latest PM item per slug across records, ordered by seq and then slug. */
function latestPmItems(records: readonly StepRecord[]): PmItemDecision[] {
  const latest = new Map<string, PmItemDecision>();
  for (const record of [...records].sort((a, b) => a.seq - b.seq)) {
    if (!record.pmItems?.length) continue;
    for (const item of record.pmItems) {
      latest.set(item.slug, item);
    }
  }
  return [...latest.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Currently unresolved rejected PM items (open or checker-unavailable). */
export function openRejectedPmItems(
  records: readonly StepRecord[],
): PmItemDecision[] {
  return latestPmItems(records).filter(
    (item) => item.status !== "decided" && item.status !== "resolved",
  );
}

/** Latest decided PM items. */
export function decidedPmItems(
  records: readonly StepRecord[],
): PmItemDecision[] {
  return latestPmItems(records).filter((item) => item.status === "decided");
}

/** Prompt repair note listing rejected items returned alone while valid edits stand. */
export function formatRejectedPmItems(
  items: readonly PmItemDecision[],
  validEditsStand: boolean,
): string {
  const header = validEditsStand
    ? "Rejected item(s) returned alone (valid edits from the previous turn stand on disk):"
    : "Unresolved rejected item(s) from a previous PM turn (still open because the plan checker could not decide):";
  const lines = items.map((item) => {
    const note = item.reason ? ` (${item.reason})` : "";
    return `- ${item.slug}: ${item.findings.join("; ")}${note}`;
  });
  return [
    header,
    ...lines,
    "Fix each item or answer once why it cannot be written as requested.",
  ].join("\n");
}

type FindingAttribution =
  | { kind: "missing-dep"; slug: string; dep: string }
  | { kind: "slugs"; slugs: string[] }
  | { kind: "global" };

interface MissingDep {
  slug: string;
  dep: string;
  finding: string;
}

const MISSING_DEP_RE =
  /^task "([^"]+)" depends on missing task or milestone "([^"]+)"$/;
const RULE_TASK_RE =
  /^\[pm\/[^\]]+\]\s+(?:frozen |kernel-authored |cancelled |steer |stall |concern |plan-check )?task "([^"]+)"/;
const TASK_RE = /^task (?:file )?"([^"]+)"/;
const SLUG_RE = /^slug "([^"]+)"/;
const CYCLE_RE = /^dependency cycle: (.+)$/;

function attributeFinding(
  finding: string,
  findingSlugs: ReadonlyMap<string, string[]>,
  touched: ReadonlySet<string>,
): FindingAttribution {
  const exact = findingSlugs.get(findingKey(finding));
  if (exact !== undefined) return { kind: "slugs", slugs: exact };
  const missingDep = MISSING_DEP_RE.exec(finding);
  if (missingDep) {
    return { kind: "missing-dep", slug: missingDep[1]!, dep: missingDep[2]! };
  }
  const ruleTask = RULE_TASK_RE.exec(finding);
  if (ruleTask) return { kind: "slugs", slugs: [ruleTask[1]!] };
  const taskMatch = TASK_RE.exec(finding);
  if (taskMatch) return { kind: "slugs", slugs: [taskMatch[1]!] };
  const slugMatch = SLUG_RE.exec(finding);
  if (slugMatch) return { kind: "slugs", slugs: [slugMatch[1]!] };
  const cycleMatch = CYCLE_RE.exec(finding);
  if (cycleMatch) {
    const members = [
      ...new Set(cycleMatch[1]!.split(/\s*->\s*/).filter(Boolean)),
    ];
    const touchedMembers = members.filter((slug) => touched.has(slug));
    return {
      kind: "slugs",
      slugs: touchedMembers.length > 0 ? touchedMembers : members,
    };
  }
  return { kind: "global" };
}

function touchedSlugs(
  taskSnapshot: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
): Set<string> {
  const touched = new Set<string>();
  for (const [slug, text] of texts) {
    if (taskSnapshot.get(slug) !== text) touched.add(slug);
  }
  return touched;
}

function addSlugFinding(
  findingsBySlug: Map<string, string[]>,
  slug: string,
  finding: string,
): void {
  const list = findingsBySlug.get(slug) ?? [];
  if (!list.includes(finding)) list.push(finding);
  findingsBySlug.set(slug, list);
}

function classifyFindings(
  introduced: readonly string[],
  findingSlugs: ReadonlyMap<string, string[]>,
  touched: ReadonlySet<string>,
): {
  unattributable: string[];
  findingsBySlug: Map<string, string[]>;
  rejected: Set<string>;
  missingDeps: MissingDep[];
} {
  const unattributable: string[] = [];
  const findingsBySlug = new Map<string, string[]>();
  const rejected = new Set<string>();
  const missingDeps: MissingDep[] = [];
  for (const finding of introduced) {
    const attr = attributeFinding(finding, findingSlugs, touched);
    if (attr.kind === "global") {
      unattributable.push(finding);
    } else if (attr.kind === "missing-dep") {
      missingDeps.push({ slug: attr.slug, dep: attr.dep, finding });
    } else {
      for (const slug of attr.slugs) {
        rejected.add(slug);
        addSlugFinding(findingsBySlug, slug, finding);
      }
    }
  }
  return { unattributable, findingsBySlug, rejected, missingDeps };
}

function peelWaitingDeps(
  pending: readonly MissingDep[],
  rejected: Set<string>,
  dependentKeys: Set<string>,
): MissingDep[] {
  const waiting: MissingDep[] = [];
  for (const entry of pending) {
    if (rejected.has(entry.dep)) {
      dependentKeys.add(findingKey(entry.finding));
    } else {
      waiting.push(entry);
    }
  }
  return waiting;
}

function rejectMissingDepRoots(
  pending: readonly MissingDep[],
  rejected: Set<string>,
  findingsBySlug: Map<string, string[]>,
): boolean {
  const pendingSlugs = new Set(pending.map((entry) => entry.slug));
  const roots = pending.filter((entry) => !pendingSlugs.has(entry.dep));
  const batch = roots.length > 0 ? roots : pending;
  let changed = false;
  for (const entry of batch) {
    if (!rejected.has(entry.slug)) {
      rejected.add(entry.slug);
      changed = true;
    }
    addSlugFinding(findingsBySlug, entry.slug, entry.finding);
  }
  return changed;
}

/**
 * A missing-dep pointing to an already-rejected slug leaves its dependent
 * sound and waiting; any other missing dep rejects its root first so
 * dependents of that root stay sound and waiting.
 */
function resolveMissingDeps(
  missingDeps: readonly MissingDep[],
  rejected: Set<string>,
  findingsBySlug: Map<string, string[]>,
  dependentKeys: Set<string>,
): void {
  let pending = [...missingDeps];
  while (pending.length > 0) {
    pending = peelWaitingDeps(pending, rejected, dependentKeys);
    if (pending.length === 0) break;
    if (!rejectMissingDepRoots(pending, rejected, findingsBySlug)) break;
  }
}

/** Pre-seed missing-dep keys for sound tasks depending on any rejected slug. */
function addRejectedDependents(
  tasks: readonly TaskFile[],
  rejected: ReadonlySet<string>,
  dependentKeys: Set<string>,
): void {
  for (const task of tasks) {
    if (rejected.has(task.slug)) continue;
    for (const dep of task.deps) {
      if (rejected.has(dep)) {
        dependentKeys.add(
          findingKey(
            `task "${task.slug}" depends on missing task or milestone "${dep}"`,
          ),
        );
      }
    }
  }
}

/**
 * Splits a derive turn's introduced findings into per-item rejections vs
 * global/unattributable findings, keeping sound edits and treating a missing
 * dependency on a rejected task as a waiting dependent rather than a defect.
 */
export function partitionItemRejections(input: {
  introduced: readonly string[];
  findingSlugs: ReadonlyMap<string, string[]>;
  taskSnapshot: ReadonlyMap<string, string>;
  texts: ReadonlyMap<string, string>;
  tasks: readonly TaskFile[];
}): ItemRejectionPartition {
  const touched = touchedSlugs(input.taskSnapshot, input.texts);
  const { unattributable, findingsBySlug, rejected, missingDeps } =
    classifyFindings(input.introduced, input.findingSlugs, touched);
  const dependentKeys = new Set<string>();
  resolveMissingDeps(missingDeps, rejected, findingsBySlug, dependentKeys);
  addRejectedDependents(input.tasks, rejected, dependentKeys);
  const kept = new Map<string, string>();
  for (const slug of touched) {
    if (rejected.has(slug)) continue;
    const text = input.texts.get(slug);
    if (text !== undefined) kept.set(slug, text);
  }
  return {
    unattributable,
    rejectedSlugs: [...rejected].sort(),
    findingsBySlug,
    kept,
    dependentKeys,
  };
}

/**
 * Keeps sound edits in `taskSnapshot` (preserving its writer-baseline binding)
 * and restores only the rejected task files through `store.tasks.restore`.
 */
export async function restoreRejectedItems(
  runtime: KernelRuntime,
  taskSnapshot: Map<string, string>,
  kept: ReadonlyMap<string, string>,
): Promise<string[]> {
  for (const [slug, text] of kept) {
    taskSnapshot.set(slug, text);
  }
  const restored = await restoreTasks(runtime, taskSnapshot);
  return restored.map((slug) => `tasks/${slug}.md`).sort();
}
