/**
 * Dependency edges over the derived task graph: an edge on parked or cancelled
 * work no continuation has retired leaves its task waiting on a stopped task,
 * so the turn that wrote it is refused instead of chaining work behind it.
 */
import {
  baseContinuations,
  milestoneMembers,
  OPEN_TASK_STATUSES,
} from "./derive/shared.js";
import type { State, TaskFile, TaskStatus } from "./types.js";

/**
 * Whether a status's dependency edges still matter: merged, finished and
 * cancelled work is history, while a fresh file has no derived status yet.
 */
function isOpen(status: TaskStatus | undefined): boolean {
  return status === undefined || OPEN_TASK_STATUSES.has(status);
}

/** Slugs whose current file defers them: no hold, live and unstarted in the given state. */
export function deferredSlugs(
  tasks: readonly TaskFile[],
  state?: Pick<State, "tasks">,
): Set<string> {
  const slugs = new Set<string>();
  for (const task of tasks) {
    if (task.deferred === undefined || task.onHold !== undefined) continue;
    const derived = state?.tasks[task.slug];
    if (
      derived !== undefined &&
      (derived.started === true ||
        !isOpen(derived.status) ||
        derived.status === "parked")
    ) {
      continue;
    }
    slugs.add(task.slug);
  }
  return slugs;
}

/** The statuses a continuation chain has to reach for a dependency edge to live. */
const LANDED = (status: TaskStatus | undefined): boolean =>
  status === "merged" || status === "finished";

const STILL_LIVE = (status: TaskStatus | undefined): boolean =>
  status !== "cancelled";

/**
 * Whether the continuation chain of `slug`, walked along `base` edges, holds a
 * task whose status the predicate accepts. `skip` is the dependent itself: its
 * own status cannot retire the edge it waits on, and anything continuing it
 * waits behind that same edge, so the walk stops there.
 */
function continuationReaches(
  slug: string,
  continuations: ReadonlyMap<string, readonly string[]>,
  status: ReadonlyMap<string, TaskStatus>,
  accept: (status: TaskStatus | undefined) => boolean,
  skip: string,
): boolean {
  const seen = new Set<string>([slug]);
  const pending = [...(continuations.get(slug) ?? [])];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current) || current === skip) continue;
    seen.add(current);
    if (accept(status.get(current))) return true;
    pending.push(...(continuations.get(current) ?? []));
  }
  return false;
}

/**
 * The finding for a task dep on stopped work no continuation retires, if any:
 * a parked slug needs a continuation that already landed, a cancelled one a
 * continuation that can still land.
 */
function stoppedTaskDepFinding(
  taskSlug: string,
  dep: string,
  depStatus: TaskStatus | undefined,
  continuations: ReadonlyMap<string, readonly string[]>,
  status: ReadonlyMap<string, TaskStatus>,
): string | undefined {
  if (
    depStatus === "parked" &&
    !continuationReaches(dep, continuations, status, LANDED, taskSlug)
  ) {
    return `task "${taskSlug}" depends on "${dep}", which is parked with no landed continuation; a parked dependency is satisfied only by one that landed`;
  }
  if (
    depStatus === "cancelled" &&
    !continuationReaches(dep, continuations, status, STILL_LIVE, taskSlug)
  ) {
    return `task "${taskSlug}" depends on "${dep}", which is cancelled with no continuation that can land; the edge can never be satisfied`;
  }
  return undefined;
}

/**
 * Findings for a milestone dep's members on stopped work no continuation
 * retires. Parked members are reported per member. Cancelled members are
 * reported only at the milestone level, as a single finding, when every
 * member is cancelled and none has a continuation that can land: a lone
 * cancelled member does not stop the milestone, but an entirely cancelled
 * one can never be satisfied. The dependent's own membership reads as live:
 * the cycle check owns that finding.
 */
function stoppedMilestoneDepFindings(
  taskSlug: string,
  dep: string,
  members: readonly string[],
  continuations: ReadonlyMap<string, readonly string[]>,
  status: ReadonlyMap<string, TaskStatus>,
): string[] {
  const findings: string[] = [];
  for (const member of members) {
    if (member === taskSlug) continue;
    const memberStatus = status.get(member);
    if (
      memberStatus === "parked" &&
      !continuationReaches(member, continuations, status, LANDED, taskSlug)
    ) {
      findings.push(
        `task "${taskSlug}" depends on milestone "${dep}", whose task "${member}" is parked with no landed continuation; a parked dependency is satisfied only by one that landed`,
      );
    }
  }
  if (
    members.length > 0 &&
    members.every((member) => status.get(member) === "cancelled") &&
    !members.some((member) =>
      continuationReaches(member, continuations, status, STILL_LIVE, taskSlug),
    )
  ) {
    findings.push(
      `task "${taskSlug}" depends on milestone "${dep}", whose tasks are all cancelled with no continuation that can land; the edge can never be satisfied`,
    );
  }
  return findings;
}

/** Missing or self-referencing dependency findings. */
export function depFindings(
  task: TaskFile,
  bySlug: ReadonlyMap<string, TaskFile>,
  milestones: ReadonlyMap<string, readonly string[]>,
): string[] {
  const findings: string[] = [];
  for (const dep of task.deps) {
    if (bySlug.has(dep)) {
      if (dep === task.slug) {
        findings.push(`task "${task.slug}" depends on itself`);
      }
      continue;
    }
    if (milestones.has(dep)) {
      if (dep === task.milestone) {
        findings.push(
          `task "${task.slug}" depends on its own milestone "${dep}"`,
        );
      }
      continue;
    }
    findings.push(
      `task "${task.slug}" depends on missing task or milestone "${dep}"`,
    );
  }
  return findings;
}

/** Dependency-cycle findings over the registered tasks. */
export function cycleFindings(
  bySlug: ReadonlyMap<string, TaskFile>,
  milestones: ReadonlyMap<string, readonly string[]>,
): string[] {
  const findings: string[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const walkTaskDeps = (slug: string, path: string[]): void => {
    if (done.has(slug)) return;
    if (visiting.has(slug)) {
      findings.push(`dependency cycle: ${[...path, slug].join(" -> ")}`);
      return;
    }
    visiting.add(slug);
    for (const dep of bySlug.get(slug)?.deps ?? []) {
      if (bySlug.has(dep)) {
        walkTaskDeps(dep, [...path, slug]);
      } else {
        for (const member of milestones.get(dep) ?? []) {
          walkTaskDeps(member, [...path, slug]);
        }
      }
    }
    visiting.delete(slug);
    done.add(slug);
  };
  for (const slug of [...bySlug.keys()].sort()) walkTaskDeps(slug, []);
  return findings;
}

/**
 * Dependency edges onto work no continuation has retired: a parked slug needs a
 * continuation that already landed, a cancelled one a continuation that can
 * still land. Milestone deps resolve per member task. The findings name both
 * slugs, so the PM turn that wrote the task can re-route the dependency
 * instead of chaining it behind stopped work.
 */
export function deadDepFindings(
  tasks: readonly TaskFile[],
  status: ReadonlyMap<string, TaskStatus>,
): string[] {
  const continuations = baseContinuations(tasks);
  const bySlug = new Set(tasks.map((task) => task.slug));
  const milestones = milestoneMembers(tasks);
  const findings: string[] = [];
  for (const task of tasks) {
    if (!isOpen(status.get(task.slug))) continue;
    for (const dep of task.deps) {
      if (!bySlug.has(dep)) {
        findings.push(
          ...stoppedMilestoneDepFindings(
            task.slug,
            dep,
            milestones.get(dep) ?? [],
            continuations,
            status,
          ),
        );
        continue;
      }
      const finding = stoppedTaskDepFinding(
        task.slug,
        dep,
        status.get(dep),
        continuations,
        status,
      );
      if (finding !== undefined) findings.push(finding);
    }
  }
  return findings;
}

/**
 * Dependency edges onto deferred work: a direct dep on a deferred task, or a
 * milestone dep whose non-deferred members can neither proceed nor are already
 * satisfied, so the deferred members are all that remains. Deferred tasks
 * themselves are skipped, as their own deps are not the caller's concern.
 */
export function deferredDepFindings(
  tasks: readonly TaskFile[],
  status: ReadonlyMap<string, TaskStatus>,
  deferred: ReadonlySet<string>,
): string[] {
  const continuations = baseContinuations(tasks);
  const bySlug = new Set(tasks.map((task) => task.slug));
  const milestones = milestoneMembers(tasks);
  const findings: string[] = [];
  for (const task of tasks) {
    if (!isOpen(status.get(task.slug)) || deferred.has(task.slug)) continue;
    for (const dep of task.deps) {
      if (bySlug.has(dep)) {
        if (deferred.has(dep)) {
          findings.push(
            `task "${task.slug}" depends on deferred task "${dep}"`,
          );
        }
        continue;
      }
      const members = milestones.get(dep) ?? [];
      const deferredMembers = members.filter((member) => deferred.has(member));
      if (deferredMembers.length === 0) continue;
      const otherMembers = members.filter((member) => !deferred.has(member));
      if (
        otherMembers.every(
          (member) =>
            !isOpen(status.get(member)) &&
            !LANDED(status.get(member)) &&
            !continuationReaches(
              member,
              continuations,
              status,
              LANDED,
              task.slug,
            ),
        )
      ) {
        findings.push(
          `task "${task.slug}" depends on milestone "${dep}", whose remaining members are deferred: ${deferredMembers.join(", ")}`,
        );
      }
    }
  }
  return findings;
}
