import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TasksView, TaskView } from "../../src/dashboard/view-types.js";
import {
  TasksContent,
  type TasksTab,
} from "../../src/dashboard/web/tasks-page.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

const baseTask: TaskView = {
  slug: "alpha",
  title: "Alpha task",
  status: "merged",
  statusGroup: "merged",
  deps: [],
  dependents: [],
  missingDeps: [],
  relatedIntentSlugs: [],
  concerns: [],
  fixes: [],
  round: 2,
  turns: 3,
  file: "tasks/alpha.md",
  body: "**alpha** body text",
  records: [],
};

const alphaTask: TaskView = {
  ...baseTask,
  kind: "development",
  type: "development",
  epic: "core",
  milestone: "m1",
  source: "m1",
  deps: ["beta", "external-dep"],
  dependents: ["gamma"],
  missingDeps: ["external-dep"],
  commit: "abcdef1234567890",
  record: "records/00010-i2-alpha-implement-r2",
};

const betaTask: TaskView = {
  ...baseTask,
  slug: "beta",
  title: "Beta task",
  status: "parked",
  statusGroup: "parked",
  kind: "spike",
  epic: "tools",
  milestone: "m2",
  dependents: ["alpha"],
  round: 1,
  turns: 0,
  file: "tasks/beta.md",
  body: "Beta body",
};

function makeTasksView(overrides: Partial<TasksView> = {}): TasksView {
  const alphaHierarchy = {
    slug: "alpha",
    title: "Alpha task",
    status: "merged",
    statusGroup: "merged",
    kind: "development",
  };
  const betaHierarchy = {
    slug: "beta",
    title: "Beta task",
    status: "parked",
    statusGroup: "parked",
    kind: "spike",
  };
  return {
    goal: "fixture-goal",
    tasks: [alphaTask, betaTask],
    graph: {
      nodes: [
        {
          id: "alpha",
          label: "alpha",
          kind: "task",
          title: "Alpha task",
          status: "merged",
          statusGroup: "merged",
        },
        {
          id: "beta",
          label: "beta",
          kind: "task",
          title: "Beta task",
          status: "parked",
          statusGroup: "parked",
        },
        { id: "m1", label: "First milestone", kind: "milestone" },
        { id: "external-dep", label: "external-dep", kind: "external" },
      ],
      edges: [
        { id: "alpha->beta", from: "alpha", to: "beta" },
        { id: "alpha->external-dep", from: "alpha", to: "external-dep" },
      ],
    },
    hierarchy: {
      epics: [
        {
          name: "core",
          tasks: [alphaHierarchy],
          milestones: [
            {
              name: "m1",
              title: "First milestone",
              tasks: [alphaHierarchy],
            },
          ],
        },
        {
          name: "tools",
          tasks: [betaHierarchy],
          milestones: [{ name: "m2", tasks: [betaHierarchy] }],
        },
      ],
    },
    epics: [],
    milestones: [],
    counts: {
      total: 2,
      open: 1,
      merged: 1,
      finished: 0,
      parked: 1,
    },
    ...overrides,
  };
}

function renderTasks(
  options: {
    data?: TasksView | null;
    error?: string | null;
    loading?: boolean;
    query?: string;
    tab?: TasksTab;
  } = {},
): string {
  const data = "data" in options ? (options.data ?? null) : makeTasksView();
  return renderThemed(
    createElement(TasksContent, {
      data,
      error: options.error ?? null,
      loading: options.loading ?? false,
      query: options.query ?? "",
      onQueryChange: () => {},
      onOpenTask: () => {},
      tab: options.tab ?? "table",
      onTabChange: () => {},
    }),
  );
}

describe("dashboard tasks page", () => {
  it("renders the tasks table with counts, filters and task links on Ant Design", () => {
    const html = renderTasks();
    expect(html).toContain("ant-card");
    expect(html).toContain("ant-tabs");
    expect(html).toContain("ant-table");
    expect(html).toContain('aria-label="Tasks rows"');
    expect(html).toContain("ant-table-filter-trigger");
    expect(html).toContain(
      'placeholder="status:merged milestone:dashboard-base slug:/^dashboard-/"',
    );
    expect(html).toContain('aria-label="Search tasks"');
    expect(html).toContain(
      "2 tasks · 1 open · 1 merged · 0 finished · 1 parked",
    );
    expect(html).toContain('href="#/tasks/alpha"');
    expect(html).toContain('href="#/tasks/beta"');
    expect(html).toContain("Alpha task");
    expect(html).toContain("Beta task");
    expect(html).toContain("ant-tag-success");
    expect(html).toContain("ant-tag-warning");
    expect(html).toContain("external-dep");
    expect(html).toContain("abcdef12");
    expect(html).toContain('title="abcdef1234567890"');
    expect(html).toContain('href="#/records/00010-i2-alpha-implement-r2"');

    const filtered = renderTasks({
      query: "slug:/^alpha$/",
      data: makeTasksView({
        query: "slug:/^alpha$/",
        tasks: [alphaTask],
      }),
    });
    expect(filtered).toContain("Filtered by");
    expect(filtered).toContain("slug:/^alpha$/");
    expect(filtered).toContain("Alpha task");
    expect(filtered).not.toContain("Beta task");
  });

  it("shows empty, loading and invalid-query states for the tasks page", () => {
    const empty = renderTasks({
      data: makeTasksView({
        tasks: [],
        graph: { nodes: [], edges: [] },
        hierarchy: { epics: [] },
        counts: { total: 0, open: 0, merged: 0, finished: 0, parked: 0 },
      }),
    });
    expect(empty).toContain("No tasks match this search.");

    const loading = renderTasks({ data: null, loading: true });
    expect(loading).toContain("Loading…");

    const invalid = renderTasks({
      data: null,
      error: "invalid regular expression: missing closing slash",
    });
    expect(invalid).toContain('role="alert"');
    expect(invalid).toContain("invalid regular expression");
    expect(invalid).toContain('aria-label="Search tasks"');
  });

  it("renders the epic and milestone hierarchy as an Ant Design tree", () => {
    const html = renderTasks({ tab: "hierarchy" });
    expect(html).toContain("ant-tree");
    expect(html).toContain("core");
    expect(html).toContain("tools");
    expect(html).toContain("First milestone");
    expect(html).toContain("(m1)");
    expect(html).toContain("1 tasks");
    expect(html).toContain('href="#/tasks/alpha"');
    expect(html).toContain('href="#/tasks/beta"');
    expect(html).toContain("Alpha task");
    expect(html).toContain("ant-tag-success");
    expect(html).toContain("ant-tag-warning");

    const empty = renderTasks({
      tab: "hierarchy",
      data: makeTasksView({ hierarchy: { epics: [] } }),
    });
    expect(empty).toContain("No tasks match this search.");
  });

  it("renders the dependency graph with React Flow and its counts", () => {
    const html = renderTasks({ tab: "graph" });
    expect(html).toContain("react-flow");
    expect(html).toContain("4 nodes · 2 dependency edges");
    expect(html).toContain("click a task to open it");
    expect(html).toContain("Alpha task");
    expect(html).toContain("milestone: First milestone");
    expect(html).toContain("external: external-dep");

    const empty = renderTasks({
      tab: "graph",
      data: makeTasksView({ graph: { nodes: [], edges: [] } }),
    });
    expect(empty).toContain("No tasks match this search.");
  });
});
