/**
 * The task graph as one turn sees it: the task's milestone, what it builds on,
 * who waits for it and what runs or waits beside it in its milestone.
 */
import { milestoneMembers } from "./derive/shared.js";
import type { TaskFile, TaskState, TaskStatus } from "./types.js";

const MAX_ENTRIES = 8;

const BESIDE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "pending",
  "ready",
  "running",
]);

function statusOf(
  states: Readonly<Record<string, TaskState>>,
  slug: string,
): TaskStatus {
  return states[slug]?.status ?? "pending";
}

function taskLine(task: TaskFile, status: TaskStatus): string {
  return `- ${task.slug} — ${task.title} (${status})`;
}

/** A milestone dep reads unsettled while any live member is, else its landed or finished members. */
function milestoneStatus(statuses: readonly TaskStatus[]): TaskStatus {
  if (statuses.includes("running")) return "running";
  if (statuses.includes("ready")) return "ready";
  if (statuses.some((status) => status === "pending" || status === "parked"))
    return "pending";
  return statuses.includes("merged") ? "merged" : "finished";
}

function listSection(
  heading: string,
  lines: readonly string[],
): string | undefined {
  if (lines.length === 0) return undefined;
  const shown = lines.slice(0, MAX_ENTRIES);
  if (lines.length > MAX_ENTRIES) {
    shown.push(
      `- … and ${lines.length - MAX_ENTRIES} more (${lines.length} total)`,
    );
  }
  return `## ${heading}\n${shown.join("\n")}`;
}

type StatusLookup = (slug: string) => TaskStatus;
type TaskBySlug = ReadonlyMap<string, TaskFile>;
type MilestoneMembers = ReturnType<typeof milestoneMembers>;

/** One dependency entry, or undefined for an unknown or fully cancelled dep. */
function dependencyLine(
  dep: string,
  bySlug: TaskBySlug,
  members: MilestoneMembers,
  status: StatusLookup,
): string | undefined {
  const depTask = bySlug.get(dep);
  if (depTask !== undefined) {
    const depStatus = status(dep);
    return depStatus === "cancelled" ? undefined : taskLine(depTask, depStatus);
  }
  const group = members.get(dep);
  if (group === undefined) return undefined;
  const groupStatuses = group
    .map(status)
    .filter((value) => value !== "cancelled");
  if (groupStatuses.length === 0) return undefined;
  return `- ${dep} — milestone (${milestoneStatus(groupStatuses)})`;
}

function buildsOnLines(
  task: TaskFile,
  bySlug: TaskBySlug,
  members: MilestoneMembers,
  status: StatusLookup,
): string[] {
  return task.deps
    .map((dep) => dependencyLine(dep, bySlug, members, status))
    .filter((line): line is string => line !== undefined);
}

/** Whether `other` waits on `task` directly or through its milestone. */
function dependsOn(
  task: TaskFile,
  other: TaskFile,
  throughMilestone: string | undefined,
): boolean {
  return (
    other.deps.includes(task.slug) ||
    (throughMilestone !== undefined && other.deps.includes(throughMilestone))
  );
}

function waitsForItLines(
  task: TaskFile,
  tasks: readonly TaskFile[],
  throughMilestone: string | undefined,
  status: StatusLookup,
): string[] {
  const lines: string[] = [];
  for (const other of tasks) {
    if (other.slug === task.slug || !dependsOn(task, other, throughMilestone))
      continue;
    const otherStatus = status(other.slug);
    if (otherStatus !== "cancelled") lines.push(taskLine(other, otherStatus));
  }
  return lines;
}

function besideLine(
  task: TaskFile,
  slug: string,
  bySlug: TaskBySlug,
  status: StatusLookup,
): string[] {
  if (slug === task.slug) return [];
  const other = bySlug.get(slug);
  if (other === undefined) return [];
  const otherStatus = status(slug);
  return BESIDE_STATUSES.has(otherStatus) ? [taskLine(other, otherStatus)] : [];
}

function besideItLines(
  task: TaskFile,
  throughMilestone: string | undefined,
  members: MilestoneMembers,
  bySlug: TaskBySlug,
  status: StatusLookup,
): string[] {
  if (throughMilestone === undefined) return [];
  return (members.get(throughMilestone) ?? []).flatMap((slug) =>
    besideLine(task, slug, bySlug, status),
  );
}

/**
 * What the task graph knows about one task, as a prepared prompt file; empty
 * when the task has no milestone, dependency or dependent.
 */
export function taskFitText(
  task: TaskFile,
  tasks: readonly TaskFile[],
  states: Readonly<Record<string, TaskState>>,
): string {
  const planned = tasks.filter((item) => item.deferred === undefined);
  const bySlug = new Map(planned.map((item) => [item.slug, item]));
  const members = milestoneMembers(planned);
  const status = (slug: string): TaskStatus => statusOf(states, slug);
  const milestone = task.milestone;
  const throughMilestone =
    milestone !== undefined && members.has(milestone) ? milestone : undefined;

  const sections = [
    ...(milestone !== undefined ? [`Milestone: ${milestone}`] : []),
    listSection("Builds on", buildsOnLines(task, bySlug, members, status)),
    listSection(
      "Waits for it",
      waitsForItLines(task, planned, throughMilestone, status),
    ),
    listSection(
      milestone !== undefined ? `Beside it in ${milestone}` : "Beside it",
      besideItLines(task, throughMilestone, members, bySlug, status),
    ),
  ].filter((section): section is string => section !== undefined);
  return sections.join("\n\n");
}
