/** Constants and predicates shared by the debt and state reducers. */

import { bySeq } from "../record-time.js";
import type { RegisterContext } from "../register-types.js";
import type { StepRecord, TaskFile, TaskState, TaskStatus } from "../types.js";

/**
 * The script record the launch appends when the front path stops: a front
 * trivial/task goal has no architect turn, so this record carries its goal
 * decision and `derive` reads it like an architect's.
 */
export const FRONT_STOP_STEP = "front-stop";

/** Task statuses that still owe their epic a live subarchitect. */
export const OPEN_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "pending",
  "ready",
  "running",
  "parked",
]);

/**
 * One open-set definition for epic rollups, plan-check work, pack sections and
 * context data: a task that still owes work is open; a retired park is history
 * because the continuation that landed its kept work settled the park's debt.
 */
export function openTask(
  task: Pick<TaskState, "status" | "supersededBy"> | undefined,
): boolean {
  return (
    task?.supersededBy === undefined &&
    OPEN_TASK_STATUSES.has(task?.status ?? "pending")
  );
}

/** Open tasks shaped for register epic validation; closed and retired tasks are history. */
export function openRegisterTasks(
  tasks: readonly TaskFile[],
  taskStates: Readonly<Record<string, TaskState>>,
): RegisterContext["tasks"] {
  return tasks.flatMap((task) => {
    const taskState = taskStates[task.slug];
    if (taskState === undefined || !openTask(taskState)) return [];
    return [{ slug: task.slug, ...(task.epic ? { epic: task.epic } : {}) }];
  });
}

/** Continuation edges: each slug's `base`, inverted to the tasks continuing it. */
export function baseContinuations(
  tasks: readonly TaskFile[],
): Map<string, string[]> {
  const continuations = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.base === undefined) continue;
    const list = continuations.get(task.base) ?? [];
    list.push(task.slug);
    continuations.set(task.base, list);
  }
  return continuations;
}

/**
 * Milestone membership: milestone slug -> member task slugs, in file order. A task slug wins over a milestone of the same name, so a colliding dep resolves as a task everywhere.
 */
export function milestoneMembers(
  tasks: readonly { slug: string; milestone?: string }[],
): Map<string, string[]> {
  const slugs = new Set(tasks.map((task) => task.slug));
  const members = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.milestone === undefined || slugs.has(task.milestone)) continue;
    const list = members.get(task.milestone) ?? [];
    list.push(task.slug);
    members.set(task.milestone, list);
  }
  return members;
}

/**
 * The two records a park's retirement compares: its own last park and each
 * slug's last verified merge.
 */
interface LandingFacts {
  parks: ReadonlyMap<string, StepRecord>;
  merges: ReadonlyMap<string, StepRecord>;
}

/**
 * Collects the last ended park and verified (`ok`) merge per slug in one pass.
 */
export function landingFacts(sorted: readonly StepRecord[]): LandingFacts {
  const parks = new Map<string, StepRecord>();
  const merges = new Map<string, StepRecord>();
  for (const rec of sorted) {
    if (rec.slug === undefined || rec.endedAt === undefined) continue;
    if (rec.step === "park") parks.set(rec.slug, rec);
    else if (rec.step === "merge" && rec.ok === true) merges.set(rec.slug, rec);
  }
  return { parks, merges };
}

/**
 * A dependency is satisfied by its own merge or finish, or by a task
 * continuing it through `base`, transitively. Only a parked or cancelled slug
 * resolves through a continuation: a live one owes its own work. A parked or
 * cancelled slug with no merged or finished continuation stays unsatisfied.
 *
 * A milestone dep is satisfied when at least one member is merged, finished
 * or retired by a landed continuation and every non-cancelled member is; a
 * cancelled member with no landed continuation neither blocks it nor counts.
 * Deferred members of a milestone are treated like cancelled members: they
 * are skipped and neither block it nor count.
 * `ignoreMilestones` (a started task keeps its admission) treats a milestone
 * as already satisfied.
 */
function depSatisfied(
  slug: string,
  statuses: ReadonlyMap<string, TaskStatus>,
  continuations: ReadonlyMap<string, readonly string[]>,
  milestones: ReadonlyMap<string, readonly string[]>,
  ignoreMilestones: boolean,
  deferred: ReadonlySet<string>,
): boolean {
  const status = statuses.get(slug);
  if (status === undefined) {
    const members = milestones.get(slug);
    if (members === undefined) return false;
    if (ignoreMilestones) return true;
    return milestoneSatisfied(
      members,
      statuses,
      continuations,
      milestones,
      deferred,
    );
  }
  if (status === "merged" || status === "finished") return true;
  if (status !== "parked" && status !== "cancelled") return false;
  const pending = [slug];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of continuations.get(current) ?? []) {
      const nextStatus = statuses.get(next);
      if (nextStatus === "merged" || nextStatus === "finished") return true;
      pending.push(next);
    }
  }
  return false;
}

/** A milestone is satisfied when every non-cancelled, non-deferred member is and at least one member is; cancelled and deferred members are skipped — they neither block it nor count, with deferred treated like cancelled. */
function milestoneSatisfied(
  members: readonly string[],
  statuses: ReadonlyMap<string, TaskStatus>,
  continuations: ReadonlyMap<string, readonly string[]>,
  milestones: ReadonlyMap<string, readonly string[]>,
  deferred: ReadonlySet<string>,
): boolean {
  let anySatisfied = false;
  for (const member of members) {
    if (deferred.has(member)) {
      continue;
    }
    const satisfied = depSatisfied(
      member,
      statuses,
      continuations,
      milestones,
      false,
      deferred,
    );
    if (satisfied) anySatisfied = true;
    else if (statuses.get(member) !== "cancelled") return false;
  }
  return anySatisfied;
}

/** Dependency edges that are not yet satisfied for `task`. */
export function unsatisfiedDeps(
  task: TaskFile,
  statuses: ReadonlyMap<string, TaskStatus>,
  continuations: ReadonlyMap<string, readonly string[]>,
  milestones: ReadonlyMap<string, readonly string[]> = new Map(),
  ignoreMilestones = false,
  deferred: ReadonlySet<string> = new Set(),
): string[] {
  return task.deps.filter(
    (dep) =>
      !depSatisfied(
        dep,
        statuses,
        continuations,
        milestones,
        ignoreMilestones,
        deferred,
      ),
  );
}

/** True when the child's last verified merge sorts after the park. */
function mergeAfterPark(
  child: string,
  park: StepRecord,
  landings: LandingFacts,
): boolean {
  const merge = landings.merges.get(child);
  return merge !== undefined && bySeq(park, merge) < 0;
}

/**
 * Visits one slug's continuations, queueing the unmerged ones; returns a merged
 * child whose verified merge landed after the park.
 */
function visitChildren(
  current: string,
  frontier: string[],
  seen: Set<string>,
  park: StepRecord,
  landings: LandingFacts,
  statuses: ReadonlyMap<string, TaskStatus>,
  continuations: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const children = [...(continuations.get(current) ?? [])].sort();
  for (const child of children) {
    if (seen.has(child)) continue;
    seen.add(child);
    if (statuses.get(child) === "merged") {
      if (mergeAfterPark(child, park, landings)) return child;
      continue;
    }
    frontier.push(child);
  }
  return undefined;
}

/**
 * The continuation that retired a parked slug's work: the shallowest slug
 * reachable along `base` edges whose verified merge came after the park. A
 * merge recorded before the park verified an earlier revision, so it leaves
 * the park live; a merged node ends its chain because its branch is history,
 * not a continuation base. An unmerged continuation is walked through (it
 * may be parked and continued again), matching dependency satisfaction.
 */
export function supersedingContinuation(
  slug: string,
  landings: LandingFacts,
  statuses: ReadonlyMap<string, TaskStatus>,
  continuations: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const park = landings.parks.get(slug);
  if (park === undefined || statuses.get(slug) !== "parked") return undefined;
  const frontier = [slug];
  const seen = new Set<string>([slug]);
  while (frontier.length > 0) {
    const landing = visitChildren(
      frontier.shift()!,
      frontier,
      seen,
      park,
      landings,
      statuses,
      continuations,
    );
    if (landing !== undefined) return landing;
  }
  return undefined;
}
