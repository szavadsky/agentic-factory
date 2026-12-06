/**
 * Pure plan-bullet and milestone edit detection against a stored baseline, plus
 * the plan-return findings raised for drifted or un-rederived entries.
 */
import {
  planBullets,
  planCancellations,
  planMilestoneTexts,
} from "../plan-file.js";
import {
  normalizeSlug,
  type PlanReviewFinding,
  type TaskStatus,
} from "../types.js";
import type {
  BulletEdit,
  MilestoneSectionMap,
  OpenTask,
  PlanText,
} from "./plan-bullets-types.js";
import type { BulletBaseline } from "./plan-sessions-types.js";

/**
 * For a task that has not started, the task file is the only artifact, so a
 * wording change to its bullet re-derives that file in place rather than
 * forcing a cancel and re-slug.
 */
function unstarted(status: TaskStatus | undefined): boolean {
  return status === undefined || status === "pending" || status === "ready";
}

function history(status: TaskStatus): boolean {
  return status === "merged" || status === "finished" || status === "cancelled";
}

function normalizeBullet(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Slugs a plan cancels: the sanctioned leave for an open task. */
function plannedCancelledSlugs(plans: readonly PlanText[]): Set<string> {
  return new Set(
    plans.flatMap((plan) => [...planCancellations(plan.text).keys()]),
  );
}

export function currentBullets(
  plans: readonly PlanText[],
): Map<string, { rel: string; text: string; line: number }> {
  const out = new Map<string, { rel: string; text: string; line: number }>();
  for (const plan of plans) {
    for (const [slug, bullet] of planBullets(plan.text)) {
      if (out.has(slug)) continue;
      out.set(slug, { rel: plan.rel, text: bullet.text, line: bullet.line });
    }
  }
  return out;
}

function baselineBullet(
  baseline: BulletBaseline,
  slug: string,
): { rel: string; text: string } | undefined {
  for (const rel of Object.keys(baseline.plans).sort()) {
    const text = baseline.plans[rel]?.[slug];
    if (text !== undefined) return { rel, text };
  }
  return undefined;
}

/** Whether the task file's revision differs from the baseline's stored one. */
function reDerived(baseline: BulletBaseline, task: OpenTask): boolean {
  const expected = baseline.revisions?.[task.slug];
  return expected !== undefined && task.revision !== expected;
}

/**
 * The open tasks whose bullet changed since the baseline: the in-place edits a
 * task file cannot carry. New bullets have no baseline entry, terminal tasks
 * are history, and a plan `cancelled:` line is the sanctioned leave, so none
 * of those is an edit. An unstarted task whose revision differs from the
 * baseline's re-derived the edit in place, so it is no edit either; an
 * un-bumped file is stale and is one.
 */
export function bulletEdits(
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  baseline: BulletBaseline | null,
): BulletEdit[] {
  if (!baseline) return [];
  const current = currentBullets(plans);
  const cancelled = plannedCancelledSlugs(plans);
  const edits: BulletEdit[] = [];
  for (const task of tasks) {
    if (task.status !== undefined && history(task.status)) continue;
    if (cancelled.has(task.slug)) continue;
    const before = baselineBullet(baseline, task.slug);
    if (!before) continue;
    const now = current.get(task.slug);
    if (now === undefined) {
      edits.push({
        slug: task.slug,
        plan: before.rel,
        baselinePlan: before.rel,
        before: before.text,
        missing: true,
        origin: "bullet",
        unstarted: unstarted(task.status),
      });
    } else if (normalizeBullet(now.text) !== normalizeBullet(before.text)) {
      if (!unstarted(task.status) || !reDerived(baseline, task)) {
        edits.push({
          slug: task.slug,
          plan: now.rel,
          baselinePlan: before.rel,
          before: before.text,
          missing: false,
          line: now.line,
          origin: "bullet",
          unstarted: unstarted(task.status),
        });
      }
    }
  }
  return edits.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The plan carrying a milestone task: its epic's plan when on disk, else its bullet's plan or `plan.md`. */
export function taskPlanRel(
  task: OpenTask,
  knownPlans: ReadonlySet<string>,
  bullets: ReadonlyMap<string, { rel: string }>,
  plans: readonly PlanText[],
  sectionsByPlan: ReadonlyMap<string, MilestoneSectionMap>,
): string | undefined {
  if (task.epic !== undefined) {
    const epicRel = `epics/${task.epic}.md`;
    if (knownPlans.has(epicRel)) return epicRel;
  }
  const bullet = bullets.get(task.slug);
  if (bullet) return bullet.rel;
  if (knownPlans.has("plan.md")) return "plan.md";
  for (const plan of plans) {
    if (
      task.milestone !== undefined &&
      sectionsByPlan.get(plan.rel)?.has(task.milestone)
    ) {
      return plan.rel;
    }
  }
  return undefined;
}

/**
 * The milestone section text a task was derived from: the kept per-task
 * entry when present, falling back to `baseline.texts` for baselines written
 * before per-task `milestones` were stored.
 */
function baselineMilestone(
  baseline: BulletBaseline,
  planRel: string,
  task: OpenTask,
): string | undefined {
  const perPlan = baseline.milestones?.[planRel];
  if (perPlan !== undefined) return perPlan[task.slug];
  const beforeText = baseline.texts?.[planRel];
  if (beforeText === undefined || task.milestone === undefined) {
    return undefined;
  }
  return planMilestoneTexts(beforeText).get(task.milestone)?.text;
}

function milestoneEditForTask(
  task: OpenTask,
  plans: readonly PlanText[],
  baseline: BulletBaseline,
  knownPlans: ReadonlySet<string>,
  bullets: ReadonlyMap<string, { rel: string }>,
  sectionsByPlan: ReadonlyMap<string, MilestoneSectionMap>,
  cancelled: ReadonlySet<string>,
): BulletEdit | undefined {
  if (task.milestone === undefined || !unstarted(task.status)) return undefined;
  if (cancelled.has(task.slug) || reDerived(baseline, task)) return undefined;
  const planRel = taskPlanRel(task, knownPlans, bullets, plans, sectionsByPlan);
  if (planRel === undefined) return undefined;
  const section = sectionsByPlan.get(planRel)?.get(task.milestone);
  if (!section) return undefined;
  const before = baselineMilestone(baseline, planRel, task);
  if (before === undefined) return undefined;
  if (normalizeBullet(section.text) === normalizeBullet(before)) {
    return undefined;
  }
  return {
    slug: task.slug,
    plan: planRel,
    baselinePlan: planRel,
    before,
    missing: false,
    line: section.line,
    origin: "milestone",
    milestone: task.milestone,
    unstarted: true,
  };
}

/**
 * The unstarted tasks serving a milestone whose section text changed since
 * the baseline without a revision bump: the milestone analogue of a bullet
 * edit.
 */
export function milestoneEdits(
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  baseline: BulletBaseline | null,
  knownPlans: ReadonlySet<string>,
): BulletEdit[] {
  if (!baseline) return [];
  const bullets = currentBullets(plans);
  const sectionsByPlan = new Map(
    plans.map((plan) => [plan.rel, planMilestoneTexts(plan.text)]),
  );
  const cancelled = plannedCancelledSlugs(plans);
  const edits: BulletEdit[] = [];
  for (const task of tasks) {
    const edit = milestoneEditForTask(
      task,
      plans,
      baseline,
      knownPlans,
      bullets,
      sectionsByPlan,
      cancelled,
    );
    if (edit) edits.push(edit);
  }
  return edits.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The plan-return findings the kernel raises for those edits. */
export function bulletEditFindings(
  edits: readonly BulletEdit[],
): PlanReviewFinding[] {
  return edits.map((edit) => {
    if (edit.missing) {
      return {
        planLine: `${edit.plan} (removed bullet "${edit.slug}")`,
        finding: `task "${edit.slug}" bullet was removed from ${edit.plan} while its task file is open; task file is immutable outside amend; cancel and re-slug, or continue via \`base\``,
      };
    }
    const planLine = `${edit.plan}:${edit.line} (${edit.slug})`;
    if (edit.origin === "milestone") {
      return {
        planLine,
        finding: `task "${edit.slug}" milestone "${edit.milestone}" text was edited in place without a revision bump; re-derive it in place and bump "revision"`,
      };
    }
    if (edit.unstarted) {
      return {
        planLine,
        finding: `task "${edit.slug}" bullet was edited in place without a revision bump; re-derive it in place and bump "revision"`,
      };
    }
    return {
      planLine,
      finding: `task "${edit.slug}" bullet was edited in place while its task file is open; task file is immutable outside amend; cancel and re-slug, or continue via \`base\``,
    };
  });
}

/** A merged task's bullet collapsed to its one line: `<slug> — merged`. */
const COLLAPSED_MERGED_BULLET = /^-\s+\S+\s+—\s+merged\.?$/iu;

/** Whether a merged bullet is already the one line the plan keeps. */
function collapsedMergedBullet(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.length === 1 && COLLAPSED_MERGED_BULLET.test(lines[0]!.trim());
}

/**
 * The merged task bullets one plan still carries in full. A merged bullet's
 * history lives in the records; the plan keeps only its one-line collapse.
 */
export function staleMergedFindings(
  planRel: string,
  text: string,
  merged: ReadonlySet<string>,
): PlanReviewFinding[] {
  const findings: PlanReviewFinding[] = [];
  for (const [raw, bullet] of planBullets(text)) {
    const slug = normalizeSlug(raw);
    if (!merged.has(slug) || collapsedMergedBullet(bullet.text)) continue;
    findings.push({
      planLine: `${planRel}:${bullet.line} (${slug})`,
      finding: `merged task "${slug}" is still carried in full; collapse it to the one line \`- ${slug} — merged.\` and keep its what and done-when in the records`,
    });
  }
  return findings;
}
