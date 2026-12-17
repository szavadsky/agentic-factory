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
  type State,
  type TaskStatus,
} from "../types.js";
import type {
  BulletEdit,
  MilestoneSectionMap,
  OpenTask,
  PlanText,
} from "./plan-bullets-types.js";
import type { BulletBaseline } from "./plan-sessions-types.js";

/** A task nobody started: its task file is the only artifact. Ready with prior turns is started work, never re-derived as fresh. */
function unstarted(task: OpenTask): boolean {
  return (
    task.started !== true &&
    (task.status === undefined ||
      task.status === "pending" ||
      task.status === "ready")
  );
}

/** Every slug reachable as a `base` ancestor of a task in the list. */
function predecessorSlugs(tasks: readonly OpenTask[]): Set<string> {
  const bySlug = new Map(tasks.map((task) => [task.slug, task] as const));
  const predecessors = new Set<string>();
  for (const task of tasks) {
    const seen = new Set<string>([task.slug]);
    let base = task.base;
    while (base !== undefined && !seen.has(base)) {
      seen.add(base);
      predecessors.add(base);
      base = bySlug.get(base)?.base;
    }
  }
  return predecessors;
}

/** Tasks ordinary revision demands never touch; only explicit stall decisions do. */
function ordinaryExcluded(
  task: OpenTask,
  predecessors: ReadonlySet<string>,
): boolean {
  return (
    task.supersededBy !== undefined ||
    (task.status === "parked" && predecessors.has(task.slug))
  );
}

/** Merged, finished and cancelled are terminal history. */
export function historyStatus(status: TaskStatus): boolean {
  return status === "merged" || status === "finished" || status === "cancelled";
}

/**
 * Slugs a plan diff ignores: closed slugs, superseded slugs, and parked
 * base-ancestors — so collapsing a predecessor's history never asks the
 * derive PM to amend it.
 */
export function planDiffIgnoredSlugs(state: State): Set<string> {
  const ignored = new Set<string>();
  for (const [slug, task] of Object.entries(state.tasks)) {
    if (task.status !== undefined && historyStatus(task.status)) {
      ignored.add(slug);
    }
    if (task.supersededBy !== undefined) {
      ignored.add(slug);
    }
  }
  for (const [slug, task] of Object.entries(state.tasks)) {
    const seen = new Set<string>([slug]);
    let base = task.base;
    while (base !== undefined && !seen.has(base)) {
      seen.add(base);
      if (state.tasks[base]?.status === "parked") {
        ignored.add(base);
      }
      base = state.tasks[base]?.base;
    }
  }
  return ignored;
}

function normalizeBullet(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** The text with every `<field>:` line removed. */
function stripFieldLines(text: string, field: string): string {
  const pattern = new RegExp(`^\\s*(?:-\\s*)?${field}:.*$`, "iu");
  return text
    .split(/\r?\n/)
    .filter((line) => !pattern.test(line))
    .join("\n");
}

/** Whether two bullets differ only in their `order:` sub-line. */
export function bulletDeltaDepsOnly(before: string, now: string): boolean {
  return (
    normalizeBullet(stripFieldLines(before, "order")) ===
    normalizeBullet(stripFieldLines(now, "order"))
  );
}

/** Normalize one `order:` token to a slug, or undefined if not a single token. */
function orderSlug(part: string): string | undefined {
  const raw = part
    .trim()
    .replace(/^and\s+/iu, "")
    .replace(/^["'`]+|["'`]+$/gu, "")
    .trim();
  if (raw === "" || /\s/u.test(raw)) return undefined;
  const slug = normalizeSlug(raw);
  return slug === "" || /\s/u.test(slug) ? undefined : slug;
}

/** Slugs named by a bullet's order line: at once/absent names none; an unrecognized form is undefined. */
export function orderTargets(bullet: string): string[] | undefined {
  for (const line of bullet.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^-\s+/, "");
    const match = /^order:\s*(.*?)\s*$/iu.exec(trimmed);
    if (match === null) continue;
    const value = (match[1] ?? "").replace(/\.+$/u, "").trim();
    if (/^at\s+once$/iu.test(value)) return [];
    const afterValue = /^after\s+(.+)$/iu.exec(value)?.[1];
    if (afterValue === undefined) return undefined;
    const targets: string[] = [];
    for (const part of afterValue.split(/\s*,\s*|\s+and\s+/iu)) {
      const slug = orderSlug(part);
      if (slug === undefined) return undefined;
      if (!targets.includes(slug)) targets.push(slug);
    }
    return targets;
  }
  return [];
}

/** Whether two milestone sections differ only in their `after:` field line. */
export function milestoneDeltaDepsOnly(before: string, now: string): boolean {
  return (
    normalizeBullet(stripFieldLines(before, "after")) ===
    normalizeBullet(stripFieldLines(now, "after"))
  );
}

function bulletAdvanceApplies(
  edit: BulletEdit,
  current: string | undefined,
  deps: readonly string[] | undefined,
): boolean {
  if (
    edit.missing === true ||
    current === undefined ||
    !bulletDeltaDepsOnly(edit.before, current)
  )
    return false;
  const targets = orderTargets(current);
  if (targets === undefined || deps === undefined) return false;
  const sortedTargets = [...targets].sort();
  const sortedDeps = [...deps].sort();
  return (
    sortedTargets.length === sortedDeps.length &&
    sortedTargets.every((target, i) => target === sortedDeps[i])
  );
}

function milestoneAdvanceApplies(
  edit: BulletEdit,
  current: string | undefined,
): boolean {
  return current !== undefined && milestoneDeltaDepsOnly(edit.before, current);
}

/** Advance a deps-only rewrite only when the slug's own bullet/milestone delta is itself deps-only; mixed instruction edits keep their old text. */
export function advanceDepsOnlyBaselines(
  keep: Map<string, { rel: string; text: string }>,
  milestoneKeep: Map<string, { rel: string; text: string }>,
  bulletEditsList: ReturnType<typeof bulletEdits>,
  milestoneEditList: ReturnType<typeof milestoneEdits>,
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  depsOnly: ReadonlySet<string>,
): void {
  const bulletEditBySlug = new Map(
    bulletEditsList.map((edit) => [edit.slug, edit]),
  );
  const milestoneEditBySlug = new Map(
    milestoneEditList.map((edit) => [edit.slug, edit]),
  );
  const bulletsNow = currentBullets(plans);
  for (const slug of depsOnly) {
    const task = tasks.find((candidate) => candidate.slug === slug);
    const bulletEdit = bulletEditBySlug.get(slug);
    if (
      bulletEdit === undefined ||
      bulletAdvanceApplies(bulletEdit, bulletsNow.get(slug)?.text, task?.deps)
    )
      keep.delete(slug);
    const milestoneEdit = milestoneEditBySlug.get(slug);
    let current: string | undefined;
    if (milestoneEdit !== undefined) {
      const milestonePlan = plans.find(
        (plan) => plan.rel === milestoneEdit.plan,
      );
      current =
        milestonePlan !== undefined && milestoneEdit.milestone !== undefined
          ? planMilestoneTexts(milestonePlan.text).get(milestoneEdit.milestone)
              ?.text
          : undefined;
    }
    if (
      milestoneEdit === undefined ||
      milestoneAdvanceApplies(milestoneEdit, current)
    )
      milestoneKeep.delete(slug);
  }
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
 * The open tasks whose bullet changed since the baseline without the task file
 * following. New bullets have no baseline entry, terminal tasks are history,
 * and a plan `cancelled:` line is the sanctioned leave, so none of those is an
 * edit. An open task, started or not, whose revision differs from the
 * baseline's amended its file to the edit, so it is no edit either; an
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
  const predecessors = predecessorSlugs(tasks);
  const edits: BulletEdit[] = [];
  for (const task of tasks) {
    if (ordinaryExcluded(task, predecessors)) continue;
    if (task.status !== undefined && historyStatus(task.status)) continue;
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
        unstarted: unstarted(task),
      });
    } else if (normalizeBullet(now.text) !== normalizeBullet(before.text)) {
      if (!reDerived(baseline, task)) {
        edits.push({
          slug: task.slug,
          plan: now.rel,
          baselinePlan: before.rel,
          before: before.text,
          missing: false,
          line: now.line,
          origin: "bullet",
          unstarted: unstarted(task),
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
  predecessors: ReadonlySet<string>,
): BulletEdit | undefined {
  if (task.milestone === undefined) return undefined;
  if (ordinaryExcluded(task, predecessors) || !unstarted(task))
    return undefined;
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
  const predecessors = predecessorSlugs(tasks);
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
      predecessors,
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
        finding: `task "${edit.slug}" bullet was removed from ${edit.plan} while its task file is open; restore the bullet, or retire the task with a \`cancelled: ${edit.slug} — reason\` line`,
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
      finding: `task "${edit.slug}" bullet was edited in place while its task is started; amend its task file in place and bump "revision": the branch is kept and its next turn sees the amendment`,
    };
  });
}

/** A closed task's bullet collapsed to its one line: `<slug> — <status>`. */
const COLLAPSED_CLOSED_BULLET =
  /^-\s+\S+\s+—\s+(merged|finished|cancelled)\.?$/iu;

/** Whether a closed bullet is already the one line the plan keeps. */
function collapsedClosedBullet(text: string, status: TaskStatus): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length !== 1) return false;
  const match = COLLAPSED_CLOSED_BULLET.exec(lines[0]!.trim());
  return match !== null && match[1]!.toLowerCase() === status.toLowerCase();
}

/**
 * The closed task bullets one plan still carries in full. A closed bullet's
 * history lives in the records; the plan keeps only its one-line collapse.
 */
export function staleClosedFindings(
  planRel: string,
  text: string,
  closed: ReadonlyMap<string, TaskStatus>,
): PlanReviewFinding[] {
  const findings: PlanReviewFinding[] = [];
  for (const [raw, bullet] of planBullets(text)) {
    const slug = normalizeSlug(raw);
    const status = closed.get(slug);
    if (status === undefined || collapsedClosedBullet(bullet.text, status))
      continue;
    findings.push({
      planLine: `${planRel}:${bullet.line} (${slug})`,
      finding: `${status} task "${slug}" is still carried in full; collapse it to the one line \`- ${slug} — ${status}.\` and keep its what and done-when in the records`,
    });
  }
  return findings;
}
