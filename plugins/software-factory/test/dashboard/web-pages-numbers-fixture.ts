import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SUMMON_TRIGGERS,
  TASK_ORIGINS,
  type SummonTrigger,
  type TaskOrigin,
} from "../../src/kernel/origin-metrics-types.js";
import type { StatusDocument } from "../../src/kernel/status-types.js";
import type {
  AgentTurn,
  DeliveryRowView,
  DeliveryView,
  IterationView,
  MetricsView,
  OverviewView,
  TaskView,
} from "../../src/dashboard/view-types.js";
import { MetricsContent } from "../../src/dashboard/web/metrics-page.js";
import { OverviewContent } from "../../src/dashboard/web/overview-page.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

const originCounts = Object.fromEntries(
  TASK_ORIGINS.map((key) => [key, 0]),
) as Record<TaskOrigin, number>;
const summonCounts = Object.fromEntries(
  SUMMON_TRIGGERS.map((key) => [key, 0]),
) as Record<SummonTrigger, number>;

const statusCost: StatusDocument["cost"] = {
  harnessCostUsd: 1.5,
  listCostUsd: 2.25,
  harnessCostPerMergedTask: 1.5,
  listCostPerMergedTask: 2.25,
  unpricedTurns: 1,
  byRole: {
    pm: {
      turns: 1,
      tokens: 100,
      harnessCostUsd: 0.5,
      listCostUsd: 0.75,
      unpricedTurns: 0,
    },
    implementer: {
      turns: 2,
      tokens: 200,
      harnessCostUsd: 0.004,
      listCostUsd: 0.5,
      unpricedTurns: 1,
    },
  },
  byModel: {
    "fake-model": {
      turns: 3,
      tokens: 300,
      harnessCostUsd: 1.5,
      listCostUsd: 1.25,
      unpricedTurns: 1,
    },
  },
};

const statusWork: StatusDocument["work"] = {
  turns: 4,
  edits: 6,
  addedLines: 100,
  removedLines: 20,
  testRuns: 3,
  byRole: {
    implementer: {
      turns: 2,
      edits: 4,
      addedLines: 80,
      removedLines: 15,
      testRuns: 2,
    },
    pm: { turns: 2, edits: 2, addedLines: 20, removedLines: 5, testRuns: 1 },
  },
  byModel: {
    "fake-model": {
      turns: 4,
      edits: 6,
      addedLines: 100,
      removedLines: 20,
      testRuns: 3,
    },
  },
};

const status: StatusDocument = {
  goal: "fixture-goal",
  status: "active",
  iteration: 2,
  iterations: 2,
  updatedAt: "2026-03-04T06:04:00.000Z",
  summary: {
    source: "pm",
    text: "PM status paragraph",
    iteration: 2,
    record: "records/00020-i2-pm-r1",
  },
  tasks: {
    open: [],
    merged: [],
    finished: [],
    parked: [],
    superseded: [],
    cancelled: [],
  },
  distance: { pending: [], parks: [], openDebt: 1 },
  recordedConcerns: 3,
  openConcerns: [],
  steers: [],
  origins: originCounts,
  summons: summonCounts,
  cost: statusCost,
  work: statusWork,
  stop: { reason: "iteration-limit", cause: "max iterations" },
  architect: {
    summary: "Architect summary",
    iteration: 2,
    decision: "continue",
    record: "records/00001-i1-architect-r1",
    decisions: [{ decision: "d1", options: ["a", "b"], rationale: "Because" }],
    tradeoffs: ["Tradeoff A"],
  },
  packBytes: 2048,
  runLog: "/tmp/goal/run.log",
  epics: { dashboard: ["alpha", "beta"] },
};

const deliveryRows: DeliveryRowView[] = [
  {
    slug: "SlugSatisfied",
    line: 1,
    satisfied: "src/a.ts",
    planned: [],
    state: "satisfied",
    label: "satisfied",
  },
  {
    slug: "SlugPlanned",
    line: 2,
    planned: ["alpha"],
    state: "planned",
    label: "planned",
  },
  {
    slug: "SlugTbd",
    line: 3,
    tbd: "no plan",
    planned: [],
    state: "tbd",
    label: "tbd",
  },
  {
    slug: "SlugEpic",
    line: 4,
    planned: [],
    epic: "dashboard",
    epicStatus: "open",
    state: "epic",
    label: "in epic",
  },
];

export const delivery: DeliveryView = {
  hasFile: true,
  known: true,
  total: 4,
  satisfied: 1,
  planned: 1,
  tbd: 1,
  epic: 1,
  unnamed: 0,
  rows: deliveryRows,
};

function makeTask(overrides: Partial<TaskView> = {}): TaskView {
  return {
    slug: "alpha",
    title: "Alpha task",
    status: "running",
    statusGroup: "open",
    deps: [],
    dependents: [],
    missingDeps: [],
    relatedIntentSlugs: [],
    concerns: [],
    fixes: [],
    records: [],
    round: 1,
    turns: 2,
    file: "tasks/alpha.md",
    body: "# Alpha",
    ...overrides,
  };
}

function makeAgentTurn(options: {
  id: string;
  role: string;
  taskSlug?: string;
  transcriptId?: string;
  summary?: string;
  seq?: number;
}): AgentTurn {
  return {
    id: options.id,
    flow: options.taskSlug ? "task" : "goal",
    role: options.role,
    taskSlug: options.taskSlug,
    transcriptId: options.transcriptId,
    record: {
      id: options.id,
      path: `records/${options.id}`,
      seq: options.seq ?? 1,
      iteration: 2,
      step: "implement",
      round: 1,
      actor: "agent",
      alias: options.role,
      model: { id: "fake-model" },
      startedAt: "2026-03-04T06:00:00.000Z",
      live: true,
      outcome: options.summary
        ? { summary: options.summary, concerns: [], forward: [] }
        : undefined,
    },
  };
}

export const overview: OverviewView = {
  goal: "fixture-goal",
  generatedAt: "2026-03-04T06:05:00.000Z",
  status,
  counts: {
    tasks: {
      total: 5,
      open: 3,
      pending: 1,
      ready: 0,
      running: 1,
      merged: 1,
      finished: 1,
      parked: 0,
      superseded: 0,
      cancelled: 0,
    },
    records: { total: 8, live: 2, agents: 5, taskRecords: 6, goalRecords: 2 },
    transcripts: { total: 3, live: 1 },
    concerns: { open: 2, openDebt: 1, recorded: 3 },
    steers: { total: 2, waiting: 1, routed: 0, answered: 1, processed: 0 },
  },
  delivery,
  spend: {
    harnessCostUsd: 1.5,
    listCostUsd: 2.25,
    harnessCostPerMergedTask: 0.75,
    listCostPerMergedTask: 1.125,
    tokens: 350,
    unpricedTurns: 1,
  },
  work: statusWork,
  activeTasks: [
    makeTask(),
    makeTask({
      slug: "beta",
      title: "Beta task",
      status: "ready",
      milestone: "dashboard-base",
      record: "records/00003-i1-beta-implement-r1",
      round: 2,
      turns: 4,
    }),
  ],
  liveAgents: [
    makeAgentTurn({
      id: "turn-pm",
      role: "pm",
      transcriptId: "tr-pm",
      summary: "Live agent summary",
    }),
    makeAgentTurn({
      id: "turn-impl",
      role: "implementer",
      taskSlug: "alpha",
      transcriptId: "tr-impl",
    }),
  ],
  latestIteration: {
    iteration: 2,
    hasSummary: true,
    hasMetrics: true,
    summaryExcerpt: "Excerpt **markdown**",
  },
  architect: status.architect ?? null,
  stop: status.stop ?? null,
  packBytes: 2048,
  runLog: status.runLog,
  epics: [{ name: "dashboard", tasks: ["alpha", "beta"] }],
  origins: { "architect-bullet": 2, steer: 1 },
  summons: { initial: 1 },
};

const iterations: IterationView[] = [
  {
    iteration: 1,
    hasSummary: true,
    hasMetrics: false,
    summary: "Iteration one summary",
  },
  {
    iteration: 2,
    hasSummary: true,
    hasMetrics: true,
    summary: "Iteration two summary",
    metrics: { turns: 2, mergedTasks: ["alpha"], nested: { mode: "fast" } },
  },
  {
    iteration: 3,
    hasSummary: false,
    hasMetrics: false,
    metricsError: "bad metrics.yaml",
  },
];

export const metrics: MetricsView = {
  goal: "fixture-goal",
  status,
  cost: statusCost,
  work: statusWork,
  delivery,
  iterations,
  goalMetrics: { totalTurns: 4, costUsd: 1.5 },
  origins: { "architect-bullet": 2, steer: 1 },
  summons: { initial: 1 },
  packBytes: 2048,
  runLog: "/tmp/goal/run.log",
  stop: status.stop ?? null,
};

export function renderOverview(
  options: {
    data?: OverviewView | null;
    error?: string | null;
    loading?: boolean;
  } = {},
): string {
  const data = "data" in options ? (options.data ?? null) : overview;
  return renderThemed(
    createElement(OverviewContent, {
      data,
      error: options.error ?? null,
      loading: options.loading ?? false,
    }),
  ).replaceAll("<!-- -->", "");
}

export function renderMetrics(
  options: {
    data?: MetricsView | null;
    error?: string | null;
    loading?: boolean;
  } = {},
): string {
  const data = "data" in options ? (options.data ?? null) : metrics;
  return renderThemed(
    createElement(MetricsContent, {
      data,
      error: options.error ?? null,
      loading: options.loading ?? false,
    }),
  ).replaceAll("<!-- -->", "");
}
