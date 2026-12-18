/**
 * The plan-bullet baseline: the text a derive turn wrote task files from, kept
 * so a later architect edit to an open task's bullet is visible instead of
 * silently dropped. A revision bump on an open task's file marks the edit
 * applied (re-derived in place when unstarted, amended when started), so it is
 * not flagged as a bullet edit.
 */
import type { SessionRef } from "../../harness/types.js";
import {
  planBullets,
  planMilestoneTexts,
  withoutBullets,
} from "../plan-file.js";
import { parseTaskFile } from "../tasks.js";
import type {
  KernelRuntime,
  PlanReviewFinding,
  State,
  TaskFile,
  TaskStatus,
  TaskTypeDefinition,
} from "../types.js";
import {
  advanceDepsOnlyBaselines,
  bulletEditFindings,
  bulletEdits,
  currentBullets,
  historyStatus,
  milestoneEdits,
  staleClosedFindings,
  taskPlanRel,
} from "./plan-bullet-edits.js";
import type {
  BulletEdit,
  MilestoneSectionMap,
  OpenTask,
  PlanText,
} from "./plan-bullets-types.js";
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
  PmTaskBaseline,
  StoredBaseline,
} from "./plan-sessions-types.js";
import { pmScopeKey } from "./scope.js";
import type { PmScope } from "./types.js";

export { staleClosedFindings };

/** Every open task file, with the state a terminal status would hide it. */
function planTaskRows(tasks: readonly TaskFile[], state: State): OpenTask[] {
  return tasks.map((task) => ({
    slug: task.slug,
    status: state.tasks[task.slug]?.status,
    revision: task.revision,
    milestone: task.milestone,
    epic: task.epic,
    base: task.base,
    deps: task.deps,
    started: state.tasks[task.slug]?.started,
    supersededBy: state.tasks[task.slug]?.supersededBy,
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
      epic: task?.epic,
      base: task?.base,
      deps: task?.deps,
      started: state.tasks[slug]?.started,
      supersededBy: state.tasks[slug]?.supersededBy,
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

/**
 * The kernel findings a plan review carries for the current plan texts: an
 * open bullet edited in place, an un-rederived bullet or milestone edit on an
 * unstarted task, and a merged, finished or cancelled bullet still carried in full. A `plan` rel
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
  const knownPlans = new Set(plans.map((p) => p.rel));
  const bulletList = bulletEdits(plans, current, baseline);
  const bulletSlugs = new Set(bulletList.map((edit) => edit.slug));
  const edits = [
    ...bulletList,
    ...milestoneEdits(plans, current, baseline, knownPlans).filter(
      (edit) => !bulletSlugs.has(edit.slug),
    ),
  ];
  const closed = new Map<string, TaskStatus>();
  for (const task of current) {
    if (task.status !== undefined && historyStatus(task.status)) {
      closed.set(task.slug, task.status);
    }
  }
  const narrowed =
    plan === undefined ? plans : plans.filter((p) => p.rel === plan);
  return [
    ...bulletEditFindings(
      plan === undefined ? edits : edits.filter((edit) => edit.plan === plan),
    ),
    ...narrowed.flatMap((p) => staleClosedFindings(p.rel, p.text, closed)),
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
  baseline: StoredBaseline;
  session?: SessionRef;
  sessions?: Record<string, SessionRef>;
  taskBaselines?: Record<string, PmTaskBaseline>;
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
      baseline,
      ...(sessions?.session ? { session: sessions.session } : {}),
      ...(sessions?.sessions ? { sessions: sessions.sessions } : {}),
      ...(sessions?.taskBaselines
        ? { taskBaselines: sessions.taskBaselines }
        : {}),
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
  historySlugs: ReadonlySet<string>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [slug, bullet] of planBullets(plan.text)) {
    if (historySlugs.has(slug)) continue;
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

function baselineOf(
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
  for (const plan of [...plans].sort((a, b) => a.rel.localeCompare(b.rel))) {
    out.plans[plan.rel] = planEntries(plan, keep, previous, historySlugs);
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

export function editKeepMap(
  edits: readonly BulletEdit[],
): Map<string, { rel: string; text: string }> {
  return new Map(
    edits.map((edit) => [
      edit.slug,
      { rel: edit.baselinePlan, text: edit.before },
    ]),
  );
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
  depsOnly: ReadonlySet<string> = new Set(),
  taskBaseline?: PmTaskBaseline,
): Promise<void> {
  const previous = await latestBulletBaseline(runtime);
  const previousSessions = await latestPlanSessions(runtime.store);
  const onDisk = new Set(
    runtime.store.plans.filesOnDisk().map((plan) => plan.rel),
  );
  const knownPlans = new Set([...onDisk, ...plans.map((plan) => plan.rel)]);
  const bulletEditList = bulletEdits(plans, tasks, previous);
  const milestoneEditList = milestoneEdits(plans, tasks, previous, knownPlans);
  const keep = editKeepMap(bulletEditList);
  const milestoneKeep = editKeepMap(milestoneEditList);
  advanceDepsOnlyBaselines(
    keep,
    milestoneKeep,
    bulletEditList,
    milestoneEditList,
    plans,
    tasks,
    depsOnly,
  );
  const closed = new Map<string, TaskStatus>();
  for (const task of tasks) {
    if (task.status !== undefined && historyStatus(task.status)) {
      closed.set(task.slug, task.status);
    }
  }
  // One saga runs one PM per epic plus the top, so each PM updates only its
  // own plan's bullets and session; the other scopes' entries are preserved.
  const { baseline, sessions } = mergeBaseline(
    onDisk,
    previous,
    previousSessions,
    baselineOf(plans, tasks, keep, milestoneKeep, previous, knownPlans),
    plans,
    session,
    scope,
    closed,
    taskBaseline,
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

/**
 * Records the revision an amend gave these slugs. The bullets stay as stored:
 * a later bullet edit is judged against the text the file was derived from,
 * and the amended revision must not read as that edit's own amend.
 */
export async function refreshBulletRevisions(
  runtime: KernelRuntime,
  iteration: number,
  tasks: readonly OpenTask[],
  slugs: readonly string[],
): Promise<void> {
  const previous = await latestBulletBaseline(runtime);
  if (!previous || slugs.length === 0) return;
  const { session: _session, sessions: _sessions, ...baseline } = previous;
  const revisions = { ...(baseline.revisions ?? {}) };
  for (const task of tasks) {
    if (slugs.includes(task.slug) && task.slug in revisions) {
      revisions[task.slug] = task.revision;
    }
  }
  await runtime.store.iterations.write(
    iteration,
    PLAN_BULLET_FILE,
    `${JSON.stringify({ ...baseline, revisions }, null, 2)}\n`,
  );
}

/**
 * This scope's fresh entries merged over the previous baseline, pruned to
 * plans on disk and to open bullets: entries for a merged, finished, or
 * cancelled task do not survive.
 */
function mergeBaseline(
  onDisk: ReadonlySet<string>,
  previous: BulletBaseline | null,
  previousSessions: PlanSessions | null,
  fresh: BulletBaseline,
  plans: readonly PlanText[],
  session: SessionRef | undefined,
  scope: PmScope,
  closed: ReadonlyMap<string, TaskStatus>,
  taskBaseline: PmTaskBaseline | undefined,
): { baseline: BulletBaseline; sessions: PlanSessions } {
  const kept = <T>(entries: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [rel, value] of Object.entries(entries)) {
      if (onDisk.has(rel)) out[rel] = value;
    }
    return out;
  };
  const openOnly = <T>(entries: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [slug, value] of Object.entries(entries)) {
      if (!closed.has(slug)) out[slug] = value;
    }
    return out;
  };
  const merged: BulletBaseline = {
    plans: {
      ...Object.fromEntries(
        Object.entries(kept(previous?.plans ?? {})).map(([rel, entries]) => [
          rel,
          openOnly(entries),
        ]),
      ),
      ...fresh.plans,
    },
  };
  const milestones = {
    ...Object.fromEntries(
      Object.entries(kept(previous?.milestones ?? {})).map(([rel, entries]) => [
        rel,
        openOnly(entries),
      ]),
    ),
    ...(fresh.milestones ?? {}),
  };
  if (Object.keys(milestones).length > 0) merged.milestones = milestones;
  const closedSlugs = new Set(closed.keys());
  const texts = Object.fromEntries(
    Object.entries({
      ...kept(previous?.texts ?? {}),
      ...Object.fromEntries(plans.map((plan) => [plan.rel, plan.text])),
    }).map(([rel, text]) => [rel, withoutBullets(text, closedSlugs)]),
  );
  if (Object.keys(texts).length > 0) merged.texts = texts;
  const revisions = {
    ...openOnly(previous?.revisions ?? {}),
    ...(fresh.revisions ?? {}),
  };
  if (Object.keys(revisions).length > 0) merged.revisions = revisions;
  const sessions: PlanSessions = {
    ...(previousSessions?.session ? { session: previousSessions.session } : {}),
    ...(previousSessions?.sessions
      ? { sessions: previousSessions.sessions }
      : {}),
  };
  const scopeKey = pmScopeKey(scope);
  const taskBaselines: Record<string, PmTaskBaseline> = {
    ...(previousSessions?.taskBaselines ?? {}),
  };
  if (session) {
    sessions.sessions = {
      ...(sessions.sessions ?? {}),
      [scopeKey]: session,
    };
    if (taskBaseline) {
      taskBaselines[scopeKey] = taskBaseline;
    } else {
      delete taskBaselines[scopeKey];
    }
  } else {
    delete taskBaselines[scopeKey];
  }
  if (Object.keys(taskBaselines).length > 0) {
    sessions.taskBaselines = taskBaselines;
  }
  const goalSession = sessions.sessions?.[""];
  if (goalSession) sessions.session = goalSession;
  return { baseline: merged, sessions };
}
