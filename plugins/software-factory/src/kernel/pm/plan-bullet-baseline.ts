/**
 * Building a fresh plan-bullet baseline from current plan texts and open
 * tasks: one plan's bullet and milestone entries, drifted slugs keeping
 * their earlier text, and the open tasks' revisions.
 */
import { planBullets, planMilestoneTexts } from "../plan-file.js";
import {
  currentBullets,
  historyStatus,
  taskPlanRel,
} from "./plan-bullet-edits.js";
import type {
  MilestoneSectionMap,
  OpenTask,
  PlanText,
} from "./plan-bullets-types.js";
import type { BulletBaseline, StoredBaseline } from "./plan-sessions-types.js";

function sortedEntries(
  entries: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const slug of Object.keys(entries).sort()) out[slug] = entries[slug]!;
  return out;
}

/** One plan's entries: current text for open tasks, except a drifted slug keeps its old text. */
function planEntries(
  plan: PlanText,
  keep: ReadonlyMap<string, { rel: string; text: string }>,
  previous: BulletBaseline | null,
  historySlugs: ReadonlySet<string>,
  openSlugs: ReadonlySet<string>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [slug, bullet] of planBullets(plan.text)) {
    // Bullets without an open task file stay out of the baseline so a rejected
    // missing required bullet is never absorbed silently on acceptance.
    if (historySlugs.has(slug) || !openSlugs.has(slug)) continue;
    const kept = keep.get(slug);
    // A drifted bullet keeps its old text in its old plan, so the finding
    // stands until the PM amends the task or the architect reverts it.
    if (kept && kept.rel !== plan.rel) continue;
    entries[slug] = kept ? kept.text : bullet.text;
  }
  for (const [slug, text] of Object.entries(previous?.plans[plan.rel] ?? {})) {
    if (historySlugs.has(slug)) continue;
    if (entries[slug] !== undefined) continue;
    if (keep.get(slug)?.rel === plan.rel) entries[slug] = text;
  }
  return sortedEntries(entries);
}

/** One plan's milestone baseline entries: current section text, except a stale task keeps its old text. */
function milestoneEntries(
  plan: PlanText,
  tasks: readonly OpenTask[],
  knownPlans: ReadonlySet<string>,
  bullets: ReadonlyMap<string, { rel: string }>,
  plans: readonly PlanText[],
  sectionsByPlan: ReadonlyMap<string, MilestoneSectionMap>,
  milestoneKeep: ReadonlyMap<string, { rel: string; text: string }>,
): Record<string, string> {
  const sections = sectionsByPlan.get(plan.rel);
  const entries: Record<string, string> = {};
  for (const task of tasks) {
    if (task.status !== undefined && historyStatus(task.status)) continue;
    if (task.milestone === undefined) continue;
    if (
      taskPlanRel(task, knownPlans, bullets, plans, sectionsByPlan) !== plan.rel
    ) {
      continue;
    }
    const kept = milestoneKeep.get(task.slug);
    if (kept && kept.rel !== plan.rel) continue;
    if (kept) {
      entries[task.slug] = kept.text;
      continue;
    }
    const section = sections?.get(task.milestone);
    if (section) entries[task.slug] = section.text;
  }
  return sortedEntries(entries);
}

/** The fresh baseline for these plans and tasks; drifted slugs keep their earlier text. */
export function baselineOf(
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  keep: ReadonlyMap<string, { rel: string; text: string }>,
  milestoneKeep: ReadonlyMap<string, { rel: string; text: string }>,
  previous: BulletBaseline | null,
  knownPlans: ReadonlySet<string>,
): BulletBaseline {
  const out: BulletBaseline = { plans: {}, milestones: {} };
  const bullets = currentBullets(plans);
  const sectionsByPlan = new Map(
    plans.map((plan) => [plan.rel, planMilestoneTexts(plan.text)]),
  );
  const historySlugs = new Set(
    tasks
      .filter((task) => task.status !== undefined && historyStatus(task.status))
      .map((task) => task.slug),
  );
  const openSlugs = new Set(
    tasks
      .filter(
        (task) => task.status === undefined || !historyStatus(task.status),
      )
      .map((task) => task.slug),
  );
  for (const plan of [...plans].sort((a, b) => a.rel.localeCompare(b.rel))) {
    out.plans[plan.rel] = planEntries(
      plan,
      keep,
      previous,
      historySlugs,
      openSlugs,
    );
    out.milestones![plan.rel] = milestoneEntries(
      plan,
      tasks,
      knownPlans,
      bullets,
      plans,
      sectionsByPlan,
      milestoneKeep,
    );
  }
  const revisions: Record<string, number> = {};
  for (const task of [...tasks].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (task.status !== undefined && historyStatus(task.status)) continue;
    if (!(task.slug in revisions)) revisions[task.slug] = task.revision;
  }
  if (Object.keys(revisions).length > 0) out.revisions = revisions;
  return out;
}

/** Narrows a stored bullet baseline to the plans owned by one PM scope. */
export function scopedBulletBaseline(
  baseline: StoredBaseline | null,
  scopePlans: readonly { plan: { rel: string } }[],
): StoredBaseline | null {
  if (!baseline) return null;
  const rels = new Set(scopePlans.map((before) => before.plan.rel));
  const keep = <T>(record: Record<string, T> | undefined) =>
    record === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(record).filter(([rel]) => rels.has(rel)),
        );
  return {
    ...baseline,
    plans: keep(baseline.plans) ?? {},
    ...(baseline.texts !== undefined ? { texts: keep(baseline.texts) } : {}),
    ...(baseline.milestones !== undefined
      ? { milestones: keep(baseline.milestones) }
      : {}),
  };
}
