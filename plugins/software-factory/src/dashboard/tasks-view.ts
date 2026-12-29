/** Read-only task views: task files joined with status and records, hierarchy and graph. */

import path from "node:path";
import { planMilestones } from "../kernel/plan-file-milestones.js";
import type { PlanMilestone } from "../kernel/plan-file-types.js";
import type { StatusDocument, StatusTask } from "../kernel/status-types.js";
import { splitTaskFrontmatter } from "../kernel/task-frontmatter.js";
import {
  asBoolean,
  asNumber,
  asRecordMap,
  asString,
  asStringArray,
  listDir,
  parseYamlFile,
  readTextFile,
} from "./read.js";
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
import type { StatusOpenConcern } from "../kernel/status-triage-types.js";

const STATUS_GROUPS = [
  "open",
  "merged",
  "finished",
  "parked",
  "superseded",
  "cancelled",
] as const;

type StatusGroup = TaskView["statusGroup"];

interface ParsedTaskFile {
  slug: string;
  title: string;
  type?: string;
  kind?: string;
  deps: string[];
  relatedIntentSlugs: string[];
  epic?: string;
  milestone?: string;
  source?: string;
  concerns: string[];
  fixes: string[];
  revision?: number;
  base?: string;
  tier?: string;
  advisory?: boolean;
  body: string;
  parseError?: string;
}

function parseTaskText(text: string, fileSlug: string): ParsedTaskFile {
  const sections = splitTaskFrontmatter(text);
  if (sections === undefined) {
    return {
      slug: fileSlug,
      title: fileSlug,
      deps: [],
      relatedIntentSlugs: [],
      concerns: [],
      fixes: [],
      body: text.trim(),
      parseError: "missing --- frontmatter ---",
    };
  }
  const parsed = parseYamlFile(sections.yaml);
  const meta = asRecordMap(parsed.value) ?? {};
  const parseError =
    parsed.error ??
    (asRecordMap(parsed.value) === undefined
      ? "frontmatter is not a mapping"
      : undefined);
  const slug = asString(meta.slug) ?? fileSlug;
  const title = asString(meta.title) ?? slug;
  return {
    slug,
    title,
    deps: asStringArray(meta.deps),
    relatedIntentSlugs: asStringArray(meta.relatedIntentSlugs),
    concerns: asStringArray(meta.concerns),
    fixes: asStringArray(meta.fixes),
    body: sections.body.trim(),
    ...(asString(meta.type) === undefined
      ? {}
      : { type: asString(meta.type)! }),
    ...(asString(meta.kind) === undefined
      ? {}
      : { kind: asString(meta.kind)! }),
    ...(asString(meta.epic) === undefined
      ? {}
      : { epic: asString(meta.epic)! }),
    ...(asString(meta.milestone) === undefined
      ? {}
      : { milestone: asString(meta.milestone)! }),
    ...(asString(meta.source) === undefined
      ? {}
      : { source: asString(meta.source)! }),
    ...(asNumber(meta.revision) === undefined
      ? {}
      : { revision: asNumber(meta.revision)! }),
    ...(asString(meta.base) === undefined
      ? {}
      : { base: asString(meta.base)! }),
    ...(asString(meta.tier) === undefined
      ? {}
      : { tier: asString(meta.tier)! }),
    ...(asBoolean(meta.advisory) === undefined
      ? {}
      : { advisory: asBoolean(meta.advisory)! }),
    ...(parseError === undefined ? {} : { parseError }),
  };
}

function readTaskFiles(goalDir: string): ParsedTaskFile[] {
  const tasksDir = path.join(goalDir, "tasks");
  const files = listDir(tasksDir)
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.endsWith(".md"),
    )
    .map((entry) => entry.name)
    .sort();
  const parsed: ParsedTaskFile[] = [];
  for (const fileName of files) {
    const text = readTextFile(path.join(tasksDir, fileName));
    if (text === undefined) continue;
    parsed.push(parseTaskText(text, fileName.replace(/\.md$/, "")));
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

function taskFileExtras(base: ParsedTaskFile): Partial<TaskView> {
  return {
    type: base.type,
    kind: base.kind,
    milestone: base.milestone,
    source: base.source,
    revision: base.revision,
    base: base.base,
    tier: base.tier,
    advisory: base.advisory,
    parseError: base.parseError,
  };
}

function taskRecordExtras(
  entry: StatusEntry | undefined,
  cause: TaskView["cause"],
  parsed: ParsedTaskFile | undefined,
): Partial<TaskView> {
  return {
    ...(cause === undefined ? {} : { cause }),
    ...(entry?.task.commit === undefined ? {} : { commit: entry.task.commit }),
    ...(entry?.task.record === undefined ? {} : { record: entry.task.record }),
    ...(parsed === undefined ? { missingFile: true } : {}),
  };
}

function buildTask(
  parsed: ParsedTaskFile | undefined,
  slug: string,
  entry: StatusEntry | undefined,
  slugRecords: readonly RecordView[],
): TaskView {
  const base = parsed ?? {
    slug,
    title: entry?.task.title ?? slug,
    deps: [],
    relatedIntentSlugs: [],
    concerns: [],
    fixes: [],
    body: "",
  };
  const status = entry?.task.status ?? "unknown";
  const group: StatusGroup = entry?.group ?? "unknown";
  const epic = base.epic ?? entry?.task.epic;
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
    ...taskFileExtras(base),
    ...(epic === undefined ? {} : { epic }),
    ...taskRecordExtras(entry, taskCause(entry?.task.cause), parsed),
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
  for (const task of tasks) {
    task.dependents = (dependents.get(task.slug) ?? []).sort();
    task.missingDeps = task.deps.filter((dep) => !slugs.has(dep));
  }
}

function buildAllTasks(
  goalDir: string,
  status: StatusDocument | null,
  records: readonly RecordView[],
): AllTasksResult {
  const taskFiles = readTaskFiles(goalDir);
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
}

/** Builds the full task list, or the matching subset when a query is given. */
export function buildTasksView(opts: TasksViewOptions): TasksView {
  const all = buildAllTasks(opts.goalDir, opts.status, opts.records);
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
}

/** Builds one task's detail with every record and matching open concerns. */
export function buildTaskDetail(opts: TaskDetailOptions): TaskDetailView {
  const all = buildAllTasks(opts.goalDir, opts.status, opts.records);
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
