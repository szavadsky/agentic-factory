/** Read-only goal views: landing overview, metrics, agents, concerns, steers, delivery. */

import path from "node:path";
import type { DeliveryRow } from "../kernel/delivery-status-types.js";
import type { StatusDocument } from "../kernel/status-types.js";
import type { TaskTypeDefinition } from "../kernel/types.js";
import { listDir, readTextFile, readYamlFile } from "./read.js";
import { readRecords } from "./record-reader.js";
import { filterItems } from "./search.js";
import { readStatusDocument } from "./status-document.js";
import { buildTasksView } from "./tasks-view.js";
import { listTranscripts } from "./transcripts.js";
import type {
  AgentRoleCount,
  AgentTurn,
  AgentsView,
  ConcernView,
  ConcernsView,
  DeliveryListView,
  DeliveryState,
  DeliveryView,
  IterationView,
  MetricsView,
  OverviewView,
  RecordView,
  RecordsListView,
  SteerView,
  SteersView,
  TaskView,
  TasksView,
} from "./view-types.js";

const DELIVERY_LABEL: Record<DeliveryState, string> = {
  satisfied: "satisfied",
  planned: "planned",
  tbd: "tbd",
  epic: "in epic",
  unnamed: "no part named",
};

function deliveryState(row: DeliveryRow): DeliveryState {
  if (row.tbd !== undefined) return "tbd";
  if (row.planned.length > 0) return "planned";
  if (row.epic !== undefined) return "epic";
  return row.satisfied !== undefined ? "satisfied" : "unnamed";
}

/** Builds the delivery status view from the status snapshot's rows. */
export function buildDeliveryView(status: StatusDocument | null): DeliveryView {
  const rows = status?.delivery ?? [];
  const view: DeliveryView = {
    hasFile: status?.delivery !== undefined,
    known: rows.length > 0,
    total: rows.length,
    satisfied: 0,
    planned: 0,
    tbd: 0,
    epic: 0,
    unnamed: 0,
    rows: rows.map((row) => {
      const state = deliveryState(row);
      return { ...row, state, label: DELIVERY_LABEL[state] };
    }),
  };
  for (const row of view.rows) view[row.state] += 1;
  return view;
}

export function buildDeliveryListView(
  status: StatusDocument | null,
  query: string | undefined,
): DeliveryListView {
  const view = buildDeliveryView(status);
  const queryText = query?.trim() ?? "";
  return {
    ...view,
    rows: filterItems(view.rows, queryText),
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

function agentTurn(record: RecordView): AgentTurn {
  return {
    id: record.id,
    flow: record.slug === undefined ? "goal" : "task",
    role: record.alias ?? record.step,
    ...(record.slug === undefined ? {} : { taskSlug: record.slug }),
    ...(record.transcriptId === undefined
      ? {}
      : { transcriptId: record.transcriptId }),
    record,
  };
}

/** All agent turns with flow and role; sorted newest seq first. */
export function buildAgentTurns(records: readonly RecordView[]): AgentTurn[] {
  return records
    .filter((record) => record.actor === "agent")
    .map(agentTurn)
    .sort((a, b) => b.record.seq - a.record.seq);
}

function roleCounts(turns: readonly AgentTurn[]): AgentRoleCount[] {
  const byRole = new Map<string, AgentRoleCount>();
  for (const turn of turns) {
    const entry = byRole.get(turn.role) ?? {
      role: turn.role,
      count: 0,
      live: 0,
    };
    entry.count += 1;
    if (turn.record.live) entry.live += 1;
    byRole.set(turn.role, entry);
  }
  return [...byRole.values()].sort(
    (a, b) => b.count - a.count || a.role.localeCompare(b.role),
  );
}

export function buildAgentsView(
  records: readonly RecordView[],
  query: string | undefined,
): AgentsView {
  const queryText = query?.trim() ?? "";
  const turns = filterItems(buildAgentTurns(records), queryText);
  return {
    agents: turns,
    live: turns.filter((turn) => turn.record.live),
    outsideTaskFlow: turns.filter((turn) => turn.flow === "goal"),
    roles: roleCounts(turns),
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

export function buildRecordsList(
  records: readonly RecordView[],
  query: string | undefined,
): RecordsListView {
  const queryText = query?.trim() ?? "";
  const filtered = filterItems(records, queryText).sort(
    (a, b) => b.seq - a.seq,
  );
  return {
    records: filtered,
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

function recordSlugMap(records: readonly RecordView[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of records) {
    if (record.slug !== undefined) map.set(record.path, record.slug);
  }
  return map;
}

function statusTaskSlugs(status: StatusDocument | null): Set<string> {
  const slugs = new Set<string>();
  if (!status) return slugs;
  for (const group of [
    "open",
    "merged",
    "finished",
    "parked",
    "superseded",
    "cancelled",
  ] as const) {
    for (const task of status.tasks?.[group] ?? []) slugs.add(task.slug);
  }
  return slugs;
}

export function buildConcernsView(
  status: StatusDocument | null,
  records: readonly RecordView[],
  query: string | undefined,
): ConcernsView {
  const byRecord = recordSlugMap(records);
  const taskSlugs = statusTaskSlugs(status);
  const sourceSlug = (source: string): string | undefined => {
    const first = source.split(/\s+/)[0];
    return first !== undefined && taskSlugs.has(first) ? first : undefined;
  };
  const all = (status?.openConcerns ?? []).map((concern): ConcernView => {
    const fromRecord =
      concern.record === undefined ? undefined : byRecord.get(concern.record);
    const taskSlug = fromRecord ?? sourceSlug(concern.source);
    return { ...concern, ...(taskSlug === undefined ? {} : { taskSlug }) };
  });
  const queryText = query?.trim() ?? "";
  const concerns = filterItems(all, queryText);
  return {
    concerns,
    open: all.length,
    openDebt:
      status?.distance?.openDebt ??
      all.filter((concern) => concern.kind === "debt").length,
    recorded: status?.recordedConcerns ?? 0,
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

export function buildSteersView(
  status: StatusDocument | null,
  records: readonly RecordView[],
  query: string | undefined,
): SteersView {
  const byRecord = recordSlugMap(records);
  const all = (status?.steers ?? []).map((steer): SteerView => {
    const taskSlug =
      steer.record === undefined ? undefined : byRecord.get(steer.record);
    return { ...steer, ...(taskSlug === undefined ? {} : { taskSlug }) };
  });
  const queryText = query?.trim() ?? "";
  return {
    steers: filterItems(all, queryText),
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

/** Iteration summaries and metrics.yaml files, ascending by iteration. */
export function readIterationViews(goalDir: string): IterationView[] {
  const root = path.join(goalDir, "iterations");
  const iterations = listDir(root)
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number.parseInt(entry.name, 10))
    .sort((a, b) => a - b);
  return iterations.map((iteration) => {
    const dir = path.join(root, String(iteration));
    const summary = readTextFile(path.join(dir, "summary.md"));
    const metricsFile = readYamlFile(path.join(dir, "metrics.yaml"));
    const view: IterationView = {
      iteration,
      hasSummary: summary !== undefined,
      hasMetrics: !metricsFile.missing && metricsFile.error === undefined,
      ...(summary === undefined ? {} : { summary }),
      ...(metricsFile.value === undefined
        ? {}
        : { metrics: metricsFile.value }),
      ...(metricsFile.error === undefined
        ? {}
        : { metricsError: metricsFile.error }),
    };
    return view;
  });
}

function countBy<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
): number {
  let count = 0;
  for (const item of items) if (predicate(item)) count += 1;
  return count;
}

interface OverviewOptions {
  goal: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir?: string;
  now?: number;
  taskTypes?: Record<string, TaskTypeDefinition>;
}

function taskCountsView(tasks: TasksView): OverviewView["counts"]["tasks"] {
  return {
    total: tasks.counts.total ?? 0,
    open: tasks.counts.open ?? 0,
    pending: tasks.counts.pending ?? 0,
    ready: tasks.counts.ready ?? 0,
    running: tasks.counts.running ?? 0,
    merged: tasks.counts.merged ?? 0,
    finished: tasks.counts.finished ?? 0,
    parked: tasks.counts.parked ?? 0,
    superseded: tasks.counts.superseded ?? 0,
    cancelled: tasks.counts.cancelled ?? 0,
  };
}

function recordCountsView(
  records: readonly RecordView[],
): OverviewView["counts"]["records"] {
  return {
    total: records.length,
    live: countBy(records, (record) => record.live),
    agents: countBy(records, (record) => record.actor === "agent"),
    taskRecords: countBy(records, (record) => record.slug !== undefined),
    goalRecords: countBy(records, (record) => record.slug === undefined),
  };
}

function concernCountsView(
  status: StatusDocument | null,
): OverviewView["counts"]["concerns"] {
  return {
    open: status?.openConcerns?.length ?? 0,
    openDebt:
      status?.distance?.openDebt ??
      countBy(status?.openConcerns ?? [], (concern) => concern.kind === "debt"),
    recorded: status?.recordedConcerns ?? 0,
  };
}

function steerCountsView(
  steers: readonly SteerView[],
): OverviewView["counts"]["steers"] {
  return {
    total: steers.length,
    waiting: countBy(steers, (steer) => steer.state === "waiting"),
    routed: countBy(steers, (steer) => steer.state === "routed"),
    answered: countBy(steers, (steer) => steer.state === "answered"),
    processed: countBy(steers, (steer) => steer.state === "processed"),
  };
}

function spendView(status: StatusDocument | null): OverviewView["spend"] {
  const cost = status?.cost;
  const byRole = cost?.byRole ?? {};
  const tokens = Object.values(byRole).reduce(
    (sum, row) => sum + (row?.tokens ?? 0),
    0,
  );
  return {
    harnessCostUsd: cost?.harnessCostUsd ?? null,
    listCostUsd: cost?.listCostUsd ?? null,
    harnessCostPerMergedTask: cost?.harnessCostPerMergedTask ?? null,
    listCostPerMergedTask: cost?.listCostPerMergedTask ?? null,
    tokens,
    unpricedTurns: cost?.unpricedTurns ?? 0,
  };
}

function activeTasksView(tasks: TasksView): TaskView[] {
  return tasks.tasks
    .filter((task) => task.statusGroup === "open")
    .sort((a, b) => {
      const rank = (statusName: string) =>
        statusName === "running" ? 0 : statusName === "ready" ? 1 : 2;
      return rank(a.status) - rank(b.status) || a.slug.localeCompare(b.slug);
    });
}

function latestIterationView(
  iterations: IterationView[],
): OverviewView["latestIteration"] {
  const latest = iterations.at(-1);
  if (latest === undefined) return null;
  return {
    iteration: latest.iteration,
    hasSummary: latest.hasSummary,
    hasMetrics: latest.hasMetrics,
    ...(latest.summary === undefined
      ? {}
      : { summaryExcerpt: latest.summary.slice(0, 400) }),
  };
}

function epicsView(
  status: StatusDocument | null,
  tasks: TasksView,
): { name: string; tasks: string[] }[] {
  return status?.epics === undefined
    ? tasks.epics
    : Object.entries(status.epics).map(([name, slugs]) => ({
        name,
        tasks: slugs,
      }));
}

/** Builds the landing page view from every on-disk source. */
export function buildOverview(opts: OverviewOptions): OverviewView {
  const { status, error } = readStatusDocument(opts.goalDir);
  const records = readRecords({
    recordsDir: opts.recordsDir,
    ...(opts.sessionsDir === undefined
      ? {}
      : { sessionsDir: opts.sessionsDir }),
  });
  const tasks = buildTasksView({
    goal: opts.goal,
    goalDir: opts.goalDir,
    status,
    records,
    ...(opts.taskTypes === undefined ? {} : { taskTypes: opts.taskTypes }),
  });
  const transcripts = listTranscripts({
    records,
    ...(opts.sessionsDir === undefined
      ? {}
      : { sessionsDir: opts.sessionsDir }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  const agents = buildAgentTurns(records);
  const delivery = buildDeliveryView(status);
  const iterations = readIterationViews(opts.goalDir);
  const steers = status?.steers ?? [];

  return {
    goal: opts.goal,
    generatedAt: new Date(opts.now ?? Date.now()).toISOString(),
    status,
    statusError: error,
    counts: {
      tasks: taskCountsView(tasks),
      records: recordCountsView(records),
      transcripts: {
        total: transcripts.length,
        live: countBy(transcripts, (transcript) => transcript.live),
      },
      concerns: concernCountsView(status),
      steers: steerCountsView(steers),
    },
    delivery,
    spend: spendView(status),
    work: status?.work ?? null,
    activeTasks: activeTasksView(tasks),
    liveAgents: agents.filter((turn) => turn.record.live),
    latestIteration: latestIterationView(iterations),
    architect: status?.architect ?? null,
    stop: status?.stop ?? null,
    packBytes: status?.packBytes,
    runLog: status?.runLog,
    epics: epicsView(status, tasks),
    origins: status?.origins ?? {},
    summons: status?.summons ?? {},
  };
}

interface MetricsOptions {
  goal: string;
  goalDir: string;
}

/** Builds the metrics view: status accounting, iterations and delivery rows. */
export function buildMetricsView(opts: MetricsOptions): MetricsView {
  const { status, error } = readStatusDocument(opts.goalDir);
  const goalMetricsFile = readYamlFile(path.join(opts.goalDir, "metrics.yaml"));
  return {
    goal: opts.goal,
    status,
    ...(error === undefined ? {} : { statusError: error }),
    cost: status?.cost ?? null,
    work: status?.work ?? null,
    delivery: buildDeliveryView(status),
    iterations: readIterationViews(opts.goalDir),
    ...(goalMetricsFile.value === undefined
      ? {}
      : { goalMetrics: goalMetricsFile.value }),
    ...(goalMetricsFile.error === undefined
      ? {}
      : { goalMetricsError: goalMetricsFile.error }),
    origins: status?.origins ?? {},
    summons: status?.summons ?? {},
    ...(status?.packBytes === undefined ? {} : { packBytes: status.packBytes }),
    ...(status?.runLog === undefined ? {} : { runLog: status.runLog }),
    stop: status?.stop ?? null,
  };
}
