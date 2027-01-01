/** Read-only task views: task files joined with status and records, hierarchy and graph. */

import path from "node:path";
import { loadProcessConfig, packageRoot } from "../kernel/config.js";
import { milestoneMembers } from "../kernel/derive/shared.js";
import { planMilestones } from "../kernel/plan-file-milestones.js";
import type { PlanMilestone } from "../kernel/plan-file-types.js";
import type { StatusDocument, StatusTask } from "../kernel/status-types.js";
import type { StatusOpenConcern } from "../kernel/status-triage-types.js";
import { parseTaskFile, TaskFileError } from "../kernel/tasks.js";
import type { TaskFile, TaskTypeDefinition } from "../kernel/types.js";
import { asRecordMap, asString, listDir, readTextFile } from "./read.js";
import { taskRecordSummary } from "./record-reader.js";
import { filterItems } from "./search.js";
import { buildHierarchy, buildMilestoneSummaries } from "./task-hierarchy.js";
import type {
  RecordView,
  TaskDetailView,
  TaskGraph,
  TaskGraphNode,
  TaskRecordSummary,
  TaskView,
  TasksView,
} from "./view-types.js";

const STATUS_GROUPS = [
  "open",
  "merged",
  "finished",
  "parked",
  "superseded",
  "cancelled",
] as const;

type StatusGroup = TaskView["statusGroup"];

interface ReadTaskFile {
  slug: string;
  task?: TaskFile;
  parseError?: string;
}

let cachedTaskTypes: Record<string, TaskTypeDefinition> | undefined;

function readTaskTypes(
  taskTypes?: Record<string, TaskTypeDefinition>,
): Record<string, TaskTypeDefinition> {
  if (taskTypes !== undefined) return taskTypes;
  if (cachedTaskTypes === undefined) {
    cachedTaskTypes = loadProcessConfig(packageRoot).taskTypes;
  }
  return cachedTaskTypes;
}

function readTaskFile(
  text: string,
  fileSlug: string,
  taskTypes: Record<string, TaskTypeDefinition>,
): ReadTaskFile {
  try {
    const task = parseTaskFile(text, fileSlug, taskTypes);
    return { slug: fileSlug, task };
  } catch (err) {
    if (err instanceof TaskFileError) {
      return { slug: fileSlug, parseError: err.message };
    }
    throw err;
  }
}

function readTaskFiles(
  goalDir: string,
  taskTypes?: Record<string, TaskTypeDefinition>,
): ReadTaskFile[] {
  const resolvedTaskTypes = readTaskTypes(taskTypes);
  const tasksDir = path.join(goalDir, "tasks");
  const files = listDir(tasksDir)
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.endsWith(".md"),
    )
    .map((entry) => entry.name)
    .sort();
  const parsed: ReadTaskFile[] = [];
  for (const fileName of files) {
    const text = readTextFile(path.join(tasksDir, fileName));
    if (text === undefined) continue;
    parsed.push(
      readTaskFile(text, fileName.replace(/\.md$/, ""), resolvedTaskTypes),
    );
  }
  return parsed;
}

interface StatusEntry {
  task: StatusTask;
  group: StatusGroup;
}

function statusIndex(status: StatusDocument | null): Map<string, StatusEntry> {
  const index = new Map<string, StatusEntry>();
  if (!status) return index;
  for (const group of STATUS_GROUPS) {
    for (const task of status.tasks[group]) {
      index.set(task.slug, { task, group });
    }
  }
  return index;
}

function groupRecords(
  records: readonly RecordView[],
): Map<string, RecordView[]> {
  const bySlug = new Map<string, RecordView[]>();
  for (const record of records) {
    if (record.slug === undefined) continue;
    const list = bySlug.get(record.slug);
    if (list) list.push(record);
    else bySlug.set(record.slug, [record]);
  }
  return bySlug;
}

function taskCause(value: unknown): TaskView["cause"] {
  const record = asRecordMap(value);
  if (!record) return undefined;
  const kind = asString(record.kind);
  const detail = asString(record.detail);
  if (kind === undefined && detail === undefined) return undefined;
  return {
    ...(kind === undefined ? {} : { kind }),
    ...(detail === undefined ? {} : { detail }),
  };
}

function taskFileExtras(file: TaskFile | undefined): Partial<TaskView> {
  if (file === undefined) return {};
  return {
    type: file.type,
    kind: file.kind,
    flow: file.flow,
    milestone: file.milestone,
    source: file.source,
    order: file.order,
    revision: file.revision,
    base: file.base,
    replaces: file.replaces,
    tier: file.tier,
    design: file.design,
    envNotes: file.envNotes,
    repairTurns: file.repairTurns,
    turnMinutes: file.turnMinutes,
    advisory: file.advisory,
  };
}

function taskRecordExtras(
  entry: StatusEntry | undefined,
  cause: TaskView["cause"],
  hasFile: boolean,
): Partial<TaskView> {
  return {
    ...(cause === undefined ? {} : { cause }),
    ...(entry?.task.commit === undefined ? {} : { commit: entry.task.commit }),
    ...(entry?.task.record === undefined ? {} : { record: entry.task.record }),
    ...(hasFile ? {} : { missingFile: true }),
  };
}

function buildTask(
  parsed: ReadTaskFile | undefined,
  slug: string,
  entry: StatusEntry | undefined,
  slugRecords: readonly RecordView[],
): TaskView {
  const file = parsed?.task;
  const base = {
    title: file?.title ?? entry?.task.title ?? slug,
    deps: file?.deps ?? [],
    relatedIntentSlugs: file?.relatedIntentSlugs ?? [],
    concerns: file?.concerns ?? [],
    fixes: file?.fixes ?? [],
    body: file?.body ?? "",
  };
  const status = entry?.task.status ?? "unknown";
  const group: StatusGroup = entry?.group ?? "unknown";
  const epic = file?.epic ?? entry?.task.epic;
  const summaries: TaskRecordSummary[] = slugRecords.map(taskRecordSummary);
  return {
    slug,
    title: base.title,
    status,
    statusGroup: group,
    deps: base.deps,
    dependents: [],
    missingDeps: [],
    relatedIntentSlugs: base.relatedIntentSlugs,
    concerns: base.concerns,
    fixes: base.fixes,
    round: entry?.task.round ?? 0,
    turns: entry?.task.turns ?? 0,
    file: `tasks/${slug}.md`,
    body: base.body,
    records: summaries,
    ...taskFileExtras(file),
    ...(parsed?.parseError === undefined
      ? {}
      : { parseError: parsed.parseError }),
    ...(epic === undefined ? {} : { epic }),
    ...taskRecordExtras(
      entry,
      taskCause(entry?.task.cause),
      parsed !== undefined,
    ),
  };
}

interface AllTasksResult {
  tasks: TaskView[];
  milestones: Map<string, PlanMilestone>;
}

function readPlanMilestones(goalDir: string): Map<string, PlanMilestone> {
  const planText = readTextFile(path.join(goalDir, "plan.md"));
  return planText === undefined
    ? new Map<string, PlanMilestone>()
    : planMilestones(planText);
}

function linkTaskDependencies(tasks: TaskView[]): void {
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    for (const dep of new Set(task.deps)) {
      const list = dependents.get(dep) ?? [];
      list.push(task.slug);
      dependents.set(dep, list);
    }
  }
  const slugs = new Set(tasks.map((task) => task.slug));
  const milestones = milestoneMembers(tasks);
  for (const task of tasks) {
    task.dependents = (dependents.get(task.slug) ?? []).sort();
    task.missingDeps = task.deps.filter(
      (dep) => !slugs.has(dep) && !milestones.has(dep),
    );
  }
}

function buildAllTasks(
  goalDir: string,
  status: StatusDocument | null,
  records: readonly RecordView[],
  taskTypes?: Record<string, TaskTypeDefinition>,
): AllTasksResult {
  const taskFiles = readTaskFiles(goalDir, taskTypes);
  const byStatus = statusIndex(status);
  const recordsBySlug = groupRecords(records);
  const parsedBySlug = new Map(taskFiles.map((task) => [task.slug, task]));
  const sortedSlugs = [
    ...new Set([...taskFiles.map((task) => task.slug), ...byStatus.keys()]),
  ].sort();
  const tasks = sortedSlugs.map((slug) =>
    buildTask(
      parsedBySlug.get(slug),
      slug,
      byStatus.get(slug),
      recordsBySlug.get(slug) ?? [],
    ),
  );
  linkTaskDependencies(tasks);
  return { tasks, milestones: readPlanMilestones(goalDir) };
}

function nodeForTask(task: TaskView): TaskGraphNode {
  return {
    id: task.slug,
    label: task.title,
    kind: "task",
    status: task.status,
    statusGroup: task.statusGroup,
    title: task.title,
    ...(task.milestone === undefined ? {} : { milestone: task.milestone }),
    ...(task.epic === undefined ? {} : { epic: task.epic }),
  };
}

function addGraphNode(
  nodes: Map<string, TaskGraphNode>,
  id: string,
  allTasks: ReadonlyMap<string, TaskView>,
  milestones: ReadonlyMap<string, PlanMilestone>,
  milestoneNames: ReadonlySet<string>,
): void {
  if (nodes.has(id)) return;
  const known = allTasks.get(id);
  if (known) {
    nodes.set(id, nodeForTask(known));
  } else if (milestones.has(id) || milestoneNames.has(id)) {
    nodes.set(id, {
      id,
      label: milestones.get(id)?.title ?? id,
      kind: "milestone",
    });
  } else {
    nodes.set(id, { id, label: id, kind: "external" });
  }
}

function buildGraph(
  tasks: readonly TaskView[],
  allTasks: ReadonlyMap<string, TaskView>,
  milestones: ReadonlyMap<string, PlanMilestone>,
): TaskGraph {
  const nodes = new Map<string, TaskGraphNode>();
  for (const task of tasks) nodes.set(task.slug, nodeForTask(task));
  const milestoneNames = new Set<string>(milestones.keys());
  for (const task of allTasks.values()) {
    if (task.milestone !== undefined) milestoneNames.add(task.milestone);
  }
  const edges: TaskGraph["edges"] = [];
  for (const task of tasks) {
    for (const dep of new Set(task.deps)) {
      addGraphNode(nodes, dep, allTasks, milestones, milestoneNames);
      const edgeId = `${task.slug}->${dep}`;
      edges.push({ id: edgeId, from: task.slug, to: dep });
    }
  }
  return { nodes: [...nodes.values()], edges };
}

function countTaskStatuses(tasks: readonly TaskView[]): Record<string, number> {
  const counts: Record<string, number> = {
    total: tasks.length,
    open: 0,
    pending: 0,
    ready: 0,
    running: 0,
    merged: 0,
    finished: 0,
    parked: 0,
    superseded: 0,
    cancelled: 0,
    unknown: 0,
  };
  for (const task of tasks) {
    counts[task.status] = (counts[task.status] ?? 0) + 1;
    if (task.statusGroup === "open") counts.open = (counts.open ?? 0) + 1;
  }
  return counts;
}

interface TasksViewOptions {
  goal: string;
  goalDir: string;
  status: StatusDocument | null;
  records: readonly RecordView[];
  query?: string;
  taskTypes?: Record<string, TaskTypeDefinition>;
}

/** Builds the full task list, or the matching subset when a query is given. */
export function buildTasksView(opts: TasksViewOptions): TasksView {
  const all = buildAllTasks(
    opts.goalDir,
    opts.status,
    opts.records,
    opts.taskTypes,
  );
  const queryText = opts.query?.trim() ?? "";
  const filtered = filterItems(all.tasks, queryText);
  const allBySlug = new Map(all.tasks.map((task) => [task.slug, task]));
  const hierarchy = buildHierarchy(filtered, all.milestones);
  const graph = buildGraph(filtered, allBySlug, all.milestones);
  const epics = hierarchy.epics.map((epic) => ({
    name: epic.name,
    tasks: epic.tasks.map((task) => task.slug),
  }));
  return {
    goal: opts.goal,
    tasks: filtered,
    graph,
    hierarchy,
    epics,
    milestones: buildMilestoneSummaries(filtered, all.milestones),
    counts: countTaskStatuses(filtered),
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

function openConcernsForTask(
  status: StatusDocument | null,
  slug: string,
  recordIds: ReadonlySet<string>,
): StatusOpenConcern[] {
  if (!status) return [];
  return status.openConcerns.filter((concern) => {
    if (concern.record !== undefined) {
      const recordId = concern.record.replace(/^records\//, "");
      if (recordIds.has(recordId)) return true;
    }
    if (concern.id !== undefined) {
      const recordId = concern.id.split("#")[0];
      if (recordId && recordIds.has(recordId)) return true;
    }
    return concern.source === slug || concern.source.startsWith(`${slug} `);
  });
}

interface TaskDetailOptions {
  goal: string;
  goalDir: string;
  status: StatusDocument | null;
  records: readonly RecordView[];
  slug: string;
  taskTypes?: Record<string, TaskTypeDefinition>;
}

/** Builds one task's detail with every record and matching open concerns. */
export function buildTaskDetail(opts: TaskDetailOptions): TaskDetailView {
  const all = buildAllTasks(
    opts.goalDir,
    opts.status,
    opts.records,
    opts.taskTypes,
  );
  const task = all.tasks.find((entry) => entry.slug === opts.slug) ?? null;
  if (task === null) {
    return { goal: opts.goal, task: null, records: [], openConcerns: [] };
  }
  const taskRecords = opts.records.filter(
    (record) => record.slug === opts.slug,
  );
  const recordIds = new Set(taskRecords.map((record) => record.id));
  return {
    goal: opts.goal,
    task,
    records: taskRecords,
    openConcerns: openConcernsForTask(opts.status, opts.slug, recordIds),
  };
}
