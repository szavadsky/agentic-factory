/**
 * The plan-bullet baseline: the text a derive turn wrote task files from, kept
 * so a later architect edit to an open task's bullet is visible instead of
 * silently dropped. Task files are immutable outside amend, so the edit can
 * only be answered in the plan. Revision bumps on a task file mark an
 * in-place re-derive of an unstarted task, which is applied rather than
 * flagged as a bullet edit.
 */
import type { SessionRef } from "../../harness/types.js";
import {
  planBullets,
  planCancellations,
  planMilestoneTexts,
} from "../plan-file.js";
import { parseTaskFile } from "../tasks.js";
import {
  type KernelRuntime,
  normalizeSlug,
  type PlanReviewFinding,
  type State,
  type TaskFile,
  type TaskStatus,
  type TaskTypeDefinition,
} from "../types.js";
import {
  iterationNumbers,
  latestPlanSessions,
  legacySessions,
  PLAN_BULLET_FILE,
  parseBaseline,
  readPlanSessions,
  writePlanSessions,
} from "./plan-sessions.js";
import type {
  BulletBaseline,
  PlanSessions,
  StoredBaseline,
} from "./plan-sessions-types.js";
import { pmScopeKey } from "./scope.js";
import type { PmScope } from "./types.js";

/** One plan's current text. Only plans a derive turn reads are baselined. */
interface PlanText {
  /** Goal-relative path: `plan.md` or `epics/<epic>.md`. */
  rel: string;
  text: string;
}

/** A task file that exists; a terminal `status` makes its bullet history. */
interface OpenTask {
  slug: string;
  status?: TaskStatus;
  revision: number;
  milestone?: string;
}

/** An open task's bullet no longer matches the text from which its file was derived. */
interface BulletEdit {
  slug: string;
  /** The plan that carries the bullet now; the baseline plan when it is gone. */
  plan: string;
  /** The plan the derived bullet lived in. */
  baselinePlan: string;
  /** The derived bullet block, kept until the architect acts. */
  before: string;
  missing: boolean;
  /** The current bullet's line, when it is still in a plan. */
  line?: number;
  /** Which text changed: the task's bullet block, or its milestone section. */
  origin: "bullet" | "milestone";
  /** The milestone whose section text changed; absent on a bullet edit. */
  milestone?: string;
  /** An unstarted task re-derives in place; a started one never does. */
  unstarted: boolean;
}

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

/** Every open task file, with the state a terminal status would hide it. */
function planTaskRows(tasks: readonly TaskFile[], state: State): OpenTask[] {
  return tasks.map((task) => ({
    slug: task.slug,
    status: state.tasks[task.slug]?.status,
    revision: task.revision,
    milestone: task.milestone,
  }));
}

/** Every task file that existed before a turn, by the status it derives to. */
export function openTaskTexts(
  texts: ReadonlyMap<string, string>,
  state: State,
  taskTypes?: Record<string, TaskTypeDefinition>,
): OpenTask[] {
  return [...texts.entries()].map(([slug, text]) => {
    let task: TaskFile | undefined;
    try {
      task = parseTaskFile(text, slug, taskTypes);
    } catch {
      task = undefined;
    }
    return {
      slug,
      status: state.tasks[slug]?.status,
      revision: task?.revision ?? 0,
      milestone: task?.milestone,
    };
  });
}

/** Every plan on disk, by goal-relative path: the ownership view for lookup. */
async function readPlanTexts(runtime: KernelRuntime): Promise<PlanText[]> {
  const out: PlanText[] = [];
  for (const plan of runtime.store.plans.filesOnDisk()) {
    const text = await runtime.store.plans.read(plan.scope);
    if (text !== null) out.push({ rel: plan.rel, text });
  }
  return out;
}

function currentBullets(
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
function bulletEdits(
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

/**
 * Milestone sections whose text differs from the baseline, by slug. The first
 * plan carrying a changed milestone wins; a removed or added milestone is no
 * text change, and other findings cover it.
 */
function changedMilestones(
  plans: readonly PlanText[],
  texts: Record<string, string>,
): Map<string, { plan: string; line: number; text: string }> {
  const changed = new Map<
    string,
    { plan: string; line: number; text: string }
  >();
  for (const plan of plans) {
    const beforeText = texts[plan.rel];
    if (beforeText === undefined) continue;
    const before = planMilestoneTexts(beforeText);
    const now = planMilestoneTexts(plan.text);
    for (const [slug, section] of now) {
      if (changed.has(slug)) continue;
      const previous = before.get(slug);
      if (!previous) continue;
      if (normalizeBullet(section.text) === normalizeBullet(previous.text)) {
        continue;
      }
      changed.set(slug, {
        plan: plan.rel,
        line: section.line,
        text: previous.text,
      });
    }
  }
  return changed;
}

/**
 * The unstarted tasks serving a milestone whose section text changed since
 * the baseline without a revision bump: the milestone analogue of a bullet
 * edit. Only a baseline that stored the plan texts carries milestone text, so
 * an older baseline yields nothing.
 */
function milestoneEdits(
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  baseline: BulletBaseline | null,
): BulletEdit[] {
  if (baseline?.texts === undefined) return [];
  const changed = changedMilestones(plans, baseline.texts);
  if (changed.size === 0) return [];
  const cancelled = plannedCancelledSlugs(plans);
  const edits: BulletEdit[] = [];
  for (const task of tasks) {
    if (task.milestone === undefined) continue;
    const section = changed.get(task.milestone);
    if (!section) continue;
    if (task.status !== undefined && history(task.status)) continue;
    if (cancelled.has(task.slug)) continue;
    if (!unstarted(task.status)) continue;
    if (reDerived(baseline, task)) continue;
    edits.push({
      slug: task.slug,
      plan: section.plan,
      baselinePlan: section.plan,
      before: section.text,
      missing: false,
      line: section.line,
      origin: "milestone",
      milestone: task.milestone,
      unstarted: true,
    });
  }
  return edits.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The plan-return findings the kernel raises for those edits. */
function bulletEditFindings(edits: readonly BulletEdit[]): PlanReviewFinding[] {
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

/**
 * The kernel findings a plan review carries for the current plan texts: an
 * open bullet edited in place, an un-rederived bullet or milestone edit on an
 * unstarted task, and a merged bullet still carried in full. A `plan` rel
 * narrows them to one plan; absent covers every plan.
 */
export async function planBulletEditFindings(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  state: State,
  plan?: string,
): Promise<PlanReviewFinding[]> {
  const current = planTaskRows(tasks, state);
  const plans = await readPlanTexts(runtime);
  const baseline = await latestBulletBaseline(runtime);
  const bulletList = bulletEdits(plans, current, baseline);
  const bulletSlugs = new Set(bulletList.map((edit) => edit.slug));
  const edits = [
    ...bulletList,
    ...milestoneEdits(plans, current, baseline).filter(
      (edit) => !bulletSlugs.has(edit.slug),
    ),
  ];
  const merged = new Set(
    current.filter((task) => task.status === "merged").map((task) => task.slug),
  );
  const narrowed =
    plan === undefined ? plans : plans.filter((p) => p.rel === plan);
  return [
    ...bulletEditFindings(
      plan === undefined ? edits : edits.filter((edit) => edit.plan === plan),
    ),
    ...narrowed.flatMap((p) => staleMergedFindings(p.rel, p.text, merged)),
  ];
}

/** The newest baseline; null before the first derive turn wrote one. */
async function latestBulletBaseline(
  runtime: KernelRuntime,
): Promise<StoredBaseline | null> {
  for (const iteration of iterationNumbers(
    await runtime.store.listDir("iterations"),
  )) {
    const text = await runtime.store.iterations.read(
      iteration,
      PLAN_BULLET_FILE,
    );
    if (text !== null) return parseBaseline(text);
  }
  return null;
}

/** A baseline's plan texts; an older baseline without them rebuilds from bullets. */
function baselinePlans(baseline: StoredBaseline): PlanText[] {
  if (baseline.texts) {
    return Object.entries(baseline.texts).map(([rel, text]) => ({ rel, text }));
  }
  return Object.keys(baseline.plans)
    .sort()
    .map((rel) => ({
      rel,
      text: Object.values(baseline.plans[rel] ?? {}).join("\n"),
    }));
}

/**
 * The plans the newest derive turn at or before `currentIteration` wrote task files
 * from, with that iteration, or null when no earlier derive turn exists.
 */
export async function previousPlanBaseline(
  runtime: KernelRuntime,
  currentIteration: number,
): Promise<{
  iteration: number;
  plans: PlanText[];
  session?: SessionRef;
  sessions?: Record<string, SessionRef>;
} | null> {
  for (const iteration of iterationNumbers(
    await runtime.store.listDir("iterations"),
  )) {
    if (iteration > currentIteration) continue;
    const text = await runtime.store.iterations.read(
      iteration,
      PLAN_BULLET_FILE,
    );
    if (text === null) continue;
    const baseline = parseBaseline(text);
    const sessions =
      (await readPlanSessions(runtime.store, iteration)) ??
      legacySessions(baseline);
    return {
      iteration,
      plans: baselinePlans(baseline),
      ...(sessions?.session ? { session: sessions.session } : {}),
      ...(sessions?.sessions ? { sessions: sessions.sessions } : {}),
    };
  }
  return null;
}

function sortedEntries(
  entries: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const slug of Object.keys(entries).sort()) out[slug] = entries[slug]!;
  return out;
}

/** One plan's entries: current text, except a drifted slug keeps its old text. */
function planEntries(
  plan: PlanText,
  keep: ReadonlyMap<string, { rel: string; text: string }>,
  previous: BulletBaseline | null,
): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [slug, bullet] of planBullets(plan.text)) {
    const kept = keep.get(slug);
    // A drifted bullet keeps its old text in its old plan, so the finding
    // stands until the architect cancels, re-slugs or reverts it.
    if (kept && kept.rel !== plan.rel) continue;
    entries[slug] = kept ? kept.text : bullet.text;
  }
  for (const [slug, text] of Object.entries(previous?.plans[plan.rel] ?? {})) {
    if (entries[slug] !== undefined) continue;
    if (keep.get(slug)?.rel === plan.rel) entries[slug] = text;
  }
  return sortedEntries(entries);
}

function baselineOf(
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  keep: ReadonlyMap<string, { rel: string; text: string }>,
  previous: BulletBaseline | null,
): BulletBaseline {
  const out: BulletBaseline = { plans: {} };
  for (const plan of [...plans].sort((a, b) => a.rel.localeCompare(b.rel))) {
    out.plans[plan.rel] = planEntries(plan, keep, previous);
  }
  const revisions: Record<string, number> = {};
  for (const task of [...tasks].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (!(task.slug in revisions)) revisions[task.slug] = task.revision;
  }
  if (Object.keys(revisions).length > 0) out.revisions = revisions;
  return out;
}

/**
 * Stores the bullets this derive turn wrote task files from. A drifted slug
 * keeps its earlier text: the finding must survive until the architect acts,
 * and a second derive must not absorb the edit it could not apply.
 */
export async function storePlanBulletBaseline(
  runtime: KernelRuntime,
  iteration: number,
  plans: readonly PlanText[],
  tasks: readonly OpenTask[],
  session?: SessionRef,
  scope: PmScope = { kind: "goal" },
): Promise<void> {
  const previous = await latestBulletBaseline(runtime);
  const previousSessions = await latestPlanSessions(runtime.store);
  const keep = new Map(
    bulletEdits(plans, tasks, previous).map((edit) => [
      edit.slug,
      { rel: edit.baselinePlan, text: edit.before },
    ]),
  );
  // One saga runs one PM per epic plus the top, so each PM updates only its
  // own plan's bullets and session; the other scopes' entries are preserved.
  const { baseline, sessions } = mergeBaseline(
    runtime,
    previous,
    previousSessions,
    baselineOf(plans, tasks, keep, previous),
    plans,
    session,
    scope,
  );
  await runtime.store.iterations.write(
    iteration,
    PLAN_BULLET_FILE,
    `${JSON.stringify(baseline, null, 2)}\n`,
  );
  if (Object.keys(sessions).length > 0) {
    await writePlanSessions(runtime.store, iteration, sessions);
  }
}

/** This scope's fresh entries merged over the previous baseline, pruned to plans on disk. */
function mergeBaseline(
  runtime: KernelRuntime,
  previous: BulletBaseline | null,
  previousSessions: PlanSessions | null,
  fresh: BulletBaseline,
  plans: readonly PlanText[],
  session: SessionRef | undefined,
  scope: PmScope,
): { baseline: BulletBaseline; sessions: PlanSessions } {
  const onDisk = new Set(
    runtime.store.plans.filesOnDisk().map((plan) => plan.rel),
  );
  const kept = <T>(entries: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [rel, value] of Object.entries(entries)) {
      if (onDisk.has(rel)) out[rel] = value;
    }
    return out;
  };
  const merged: BulletBaseline = {
    plans: { ...kept(previous?.plans ?? {}), ...fresh.plans },
  };
  const texts = {
    ...kept(previous?.texts ?? {}),
    ...Object.fromEntries(plans.map((plan) => [plan.rel, plan.text])),
  };
  if (Object.keys(texts).length > 0) merged.texts = texts;
  const revisions = {
    ...(previous?.revisions ?? {}),
    ...(fresh.revisions ?? {}),
  };
  if (Object.keys(revisions).length > 0) merged.revisions = revisions;
  const sessions: PlanSessions = {
    ...(previousSessions?.session ? { session: previousSessions.session } : {}),
    ...(previousSessions?.sessions
      ? { sessions: previousSessions.sessions }
      : {}),
  };
  if (session) {
    sessions.sessions = {
      ...(sessions.sessions ?? {}),
      [pmScopeKey(scope)]: session,
    };
  }
  const goalSession = sessions.sessions?.[""];
  if (goalSession) sessions.session = goalSession;
  return { baseline: merged, sessions };
}
