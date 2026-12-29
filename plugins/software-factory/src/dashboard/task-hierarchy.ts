/** Task hierarchy by epic and milestone for the dashboard tasks view. */

import type { PlanMilestone } from "../kernel/plan-file-types.js";
import type {
  EpicHierarchy,
  HierarchyTask,
  MilestoneHierarchy,
  MilestoneSummary,
  TaskHierarchy,
  TaskView,
} from "./view-types.js";

function hierarchyTask(task: TaskView): HierarchyTask {
  return {
    slug: task.slug,
    title: task.title,
    status: task.status,
    statusGroup: task.statusGroup,
    ...(task.kind === undefined ? {} : { kind: task.kind }),
  };
}

function milestoneNameOrder(
  milestones: ReadonlyMap<string, PlanMilestone>,
): (name: string) => number {
  return (name) => milestones.get(name)?.line ?? Number.MAX_SAFE_INTEGER;
}

function compareMilestoneNames(
  a: string,
  b: string,
  order: (name: string) => number,
): number {
  if (a === "unassigned") return 1;
  if (b === "unassigned") return -1;
  const lineDiff = order(a) - order(b);
  return lineDiff !== 0 ? lineDiff : a.localeCompare(b);
}

function compareEpicNames(a: string, b: string): number {
  if (a === "goal") return 1;
  if (b === "goal") return -1;
  return a.localeCompare(b);
}

/** Groups tasks into epics, then milestones, with plan-line ordering. */
export function buildHierarchy(
  tasks: readonly TaskView[],
  milestones: ReadonlyMap<string, PlanMilestone>,
): TaskHierarchy {
  const epics = new Map<string, Map<string, TaskView[]>>();
  for (const task of tasks) {
    const epic = task.epic ?? "goal";
    const milestone = task.milestone ?? "unassigned";
    const milestoneMap = epics.get(epic) ?? new Map<string, TaskView[]>();
    const list = milestoneMap.get(milestone) ?? [];
    list.push(task);
    milestoneMap.set(milestone, list);
    epics.set(epic, milestoneMap);
  }
  const order = milestoneNameOrder(milestones);
  const orderedEpics: EpicHierarchy[] = [...epics.entries()]
    .sort(([a], [b]) => compareEpicNames(a, b))
    .map(([name, milestoneMap]) => {
      const orderedMilestones: MilestoneHierarchy[] = [
        ...milestoneMap.entries(),
      ]
        .sort(([a], [b]) => compareMilestoneNames(a, b, order))
        .map(([milestoneName, list]) => {
          const title = milestones.get(milestoneName)?.title;
          return {
            name: milestoneName,
            ...(title === undefined ? {} : { title }),
            tasks: list.map(hierarchyTask),
          };
        });
      const direct = [...milestoneMap.values()].flat().map(hierarchyTask);
      return { name, milestones: orderedMilestones, tasks: direct };
    });
  return { epics: orderedEpics };
}

/** Plan milestones in plan order plus task-only milestones. */
export function buildMilestoneSummaries(
  tasks: readonly TaskView[],
  milestones: ReadonlyMap<string, PlanMilestone>,
): MilestoneSummary[] {
  const byName = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.milestone === undefined) continue;
    const list = byName.get(task.milestone) ?? [];
    list.push(task.slug);
    byName.set(task.milestone, list);
  }
  const summaries: MilestoneSummary[] = [];
  for (const milestone of milestones.values()) {
    summaries.push({
      name: milestone.slug,
      title: milestone.title,
      after: [...milestone.after],
      tasks: (byName.get(milestone.slug) ?? []).sort(),
    });
  }
  const extra = [...byName.keys()]
    .filter((name) => !milestones.has(name))
    .sort();
  for (const name of extra) {
    summaries.push({ name, after: [], tasks: (byName.get(name) ?? []).sort() });
  }
  return summaries;
}
