import { describe, expect, it } from "bun:test";
import type { DeliveryView } from "../../src/dashboard/view-types.js";
import {
  delivery,
  metrics,
  overview,
  renderMetrics,
  renderOverview,
} from "./web-pages-numbers-fixture.js";

describe("dashboard overview page", () => {
  it("renders every panel, statistic, chart and link", () => {
    const html = renderOverview();
    expect(html).toContain('aria-label="Delivery status chart"');
    expect(html).toContain('role="img"');
    expect(html).toContain("recharts-responsive-container");
    expect(html).toContain("ant-card");
    expect(html).toContain("ant-statistic");
    expect(html).toContain("ant-table");

    expect(html).toContain("PM status paragraph");
    expect(html).toContain("stopped: iteration-limit — max iterations");
    expect(html).toContain("PM summary, iteration 2");
    expect(html).toContain('href="#/records/00020-i2-pm-r1"');
    expect(html).toContain("last pack 2.0 KiB");

    expect(html).toContain("2 landed");
    expect(html).toContain("3 open (1 running)");
    expect(html).toContain("4 slugs");
    expect(html).toContain("satisfied 1 · planned 1 · tbd 1 · in epic 1");
    expect(html).toContain("$1.50");
    expect(html).toContain("list $2.25 · 350 tokens · 1 unpriced turns");
    expect(html).toContain("4 turns");
    expect(html).toContain("6 edits · +100/-20 lines · 3 test runs");
    expect(html).toContain("1 open debt · 3 recorded");
    expect(html).toContain("Records &amp; transcripts");
    expect(html).toContain('href="#/concerns"');
    expect(html).toContain('href="#/steers"');
    expect(html).toContain('href="#/agents"');
    expect(html).toContain('href="#/transcripts"');
    expect(html).toContain('href="#/metrics"');

    expect(html).toContain("SlugSatisfied: satisfied");
    expect(html).toContain("SlugEpic: in epic");
    expect(html).toContain("All delivery rows");
    expect(html).toContain("dashboard · 2");
    expect(html).toContain("origins: architect-bullet 2 · steer 1");
    expect(html).toContain("summons: initial 1");
    expect(html).toContain("/tmp/goal/run.log");
    expect(html).toContain("<strong>markdown</strong>");

    expect(html).toContain("Alpha task");
    expect(html).toContain("Beta task");
    expect(html).toContain('href="#/tasks/alpha"');
    expect(html).toContain('href="#/tasks/beta"');
    expect(html).toContain("dashboard-base");
    expect(html).toContain('href="#/tasks"');

    expect(html).toContain("Live agent summary");
    expect(html).toContain("implementer");
    expect(html).toContain("goal turn");
    expect(html).toContain('href="#/transcripts/tr-pm"');

    expect(html).toContain("Architect summary");
    expect(html).toContain("decision continue");
    expect(html).toContain("d1");
    expect(html).toContain("Because");
    expect(html).toContain("Tradeoffs");
    expect(html).toContain("Tradeoff A");
  });

  it("renders overview empty, error and loading states", () => {
    const emptyDelivery: DeliveryView = {
      ...delivery,
      hasFile: false,
      known: false,
      total: 0,
      satisfied: 0,
      planned: 0,
      tbd: 0,
      epic: 0,
      unnamed: 0,
      rows: [],
    };
    const empty = renderOverview({
      data: {
        ...overview,
        delivery: emptyDelivery,
        activeTasks: [],
        liveAgents: [],
        architect: null,
        latestIteration: null,
      },
    });
    expect(empty).toContain("No delivery-status.md written yet.");
    expect(empty).toContain("not reported");
    expect(empty).not.toContain('aria-label="Delivery status chart"');
    expect(empty).not.toContain("All delivery rows");
    expect(empty).toContain("No matching active tasks.");
    expect(empty).toContain("No live agent turn.");
    expect(empty).toContain("No architect outcome recorded yet.");
    expect(empty).toContain("no iteration recorded yet");

    const noRows = renderOverview({
      data: {
        ...overview,
        delivery: { ...emptyDelivery, hasFile: true },
      },
    });
    expect(noRows).toContain("delivery-status.md has no slug rows.");

    const statusError = renderOverview({
      data: {
        ...overview,
        status: null,
        statusError: "status read failed",
      },
    });
    expect(statusError).toContain("status read failed");
    const noSummary = renderOverview({
      data: { ...overview, status: null, statusError: undefined },
    });
    expect(noSummary).toContain("No status summary written yet.");

    const failed = renderOverview({ data: null, error: "overview boom" });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("overview boom");
    const missing = renderOverview({ data: null });
    expect(missing).toContain("overview unavailable");
    const loading = renderOverview({ data: null, loading: true });
    expect(loading).toContain("Loading…");
  });
});

describe("dashboard metrics page", () => {
  it("renders every metrics panel and table, without a delivery chart", () => {
    const html = renderMetrics();
    expect(html).toContain("ant-table");
    expect(html).toContain("Spend");
    expect(html).toContain("Per merged task");
    expect(html).toContain("Pack &amp; log");
    expect(html).toContain("Last stop");
    expect(html).toContain("iteration-limit");
    expect(html).toContain("max iterations");
    expect(html).toContain("Cost by role");
    expect(html).toContain("Cost by model");
    expect(html).toContain("Work by role");
    expect(html).toContain("Work by model");
    expect(html).toContain("By role");
    expect(html).toContain("By model");
    expect(html).toContain("Harness cost");
    expect(html).toContain("List cost");
    expect(html).toContain("Unpriced");
    expect(html).toContain("Added lines");
    expect(html).toContain("Removed lines");
    expect(html).toContain("Test runs");
    expect(html).toContain("Intent slug");
    expect(html).toContain("Satisfied");
    expect(html).toContain("Planned");
    expect(html).toContain("Tbd");
    expect(html).toContain("Epic");

    expect(html).toContain("pm");
    expect(html).toContain("implementer");
    expect(html).toContain("fake-model");
    expect(html).toContain("$0.0040");
    expect(html).toContain("$1.50");
    expect(html).toContain("list $2.25 · unpriced turns 1");
    expect(html).toContain("6 edits · +100/-20 · 3 test runs");
    expect(html).toContain("2.0 KiB");
    expect(html).toContain("/tmp/goal/run.log");

    expect(html).toContain(
      "satisfied 1 · planned 1 · tbd 1 · in epic 1 · unnamed 0",
    );
    expect(html).toContain("SlugSatisfied");
    expect(html).toContain("src/a.ts");
    expect(html).toContain("dashboard: open");
    expect(html).toContain('aria-label="Search delivery rows"');
    expect(html).toContain('aria-label="Search iterations"');
    expect(html).toContain('aria-label="Search By role"');
    expect(html).toContain('aria-label="Search By model"');

    expect(html).toContain("Iteration 1");
    expect(html).toContain("Iteration 2");
    expect(html).toContain("Iteration 3");
    expect(html.indexOf("Iteration 3")).toBeLessThan(
      html.indexOf("Iteration 2"),
    );
    expect(html.indexOf("Iteration 2")).toBeLessThan(
      html.indexOf("Iteration 1"),
    );
    expect(html).toContain("bad metrics.yaml");
    expect(html).toContain("No summary.md.");
    expect(html).toContain("metrics.yaml");
    expect(html).toContain("metrics.json");
    expect(html).toContain("mergedTasks");
    expect(html).toContain("fast");

    expect(html).toContain("Goal metrics.yaml");
    expect(html).toContain("totalTurns");
    expect(html).toContain("costUsd");
    expect(html).toContain("origin architect-bullet: 2");
    expect(html).toContain("summon initial: 1");

    expect(html).not.toContain('aria-label="Delivery status chart"');
    expect(html).not.toContain("<canvas");
  });

  it("renders metrics empty, error and loading states", () => {
    const empty = renderMetrics({
      data: {
        goal: "fixture-goal",
        status: null,
        cost: null,
        work: null,
        delivery: {
          ...delivery,
          hasFile: false,
          known: false,
          total: 0,
          satisfied: 0,
          planned: 0,
          tbd: 0,
          epic: 0,
          unnamed: 0,
          rows: [],
        },
        iterations: [],
        origins: {},
        summons: {},
        stop: null,
      },
    });
    expect(empty).toContain("No delivery-status.md written yet.");
    expect(empty).not.toContain("Intent slug");
    expect(empty).toContain("No iterations recorded yet.");
    expect(empty).not.toContain("Goal metrics.yaml");
    expect(empty).not.toContain("Last stop");
    expect(empty).toContain("n/a");
    expect(empty).toContain("no run log recorded");
    expect(empty).toContain("No rows.");

    const noRows = renderMetrics({
      data: {
        ...metrics,
        delivery: { ...delivery, hasFile: true, known: false, total: 0 },
      },
    });
    expect(noRows).toContain("delivery-status.md has no slug rows.");

    const goalError = renderMetrics({
      data: {
        ...metrics,
        goalMetrics: { totalTurns: 4 },
        goalMetricsError: "goal metrics broken",
      },
    });
    expect(goalError).toContain("goal metrics broken");

    const statusError = renderMetrics({
      data: { ...metrics, status: null, statusError: "metrics status failed" },
    });
    expect(statusError).toContain("metrics status failed");

    const failed = renderMetrics({ data: null, error: "metrics boom" });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("metrics boom");
    const missing = renderMetrics({ data: null });
    expect(missing).toContain("metrics unavailable");
    const loading = renderMetrics({ data: null, loading: true });
    expect(loading).toContain("Loading…");
  });
});
