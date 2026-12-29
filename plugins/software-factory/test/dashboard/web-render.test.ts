import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  OverviewView,
  RecordView,
  TaskDetailView,
} from "../../src/dashboard/view-types.js";
import { Markdown } from "../../src/dashboard/web/components.js";
import { OverviewStats } from "../../src/dashboard/web/overview-page.js";
import { RecordCard } from "../../src/dashboard/web/record-view.js";
import { TaskDetailContent } from "../../src/dashboard/web/task-detail-page.js";

const overview: OverviewView = {
  goal: "fixture-goal",
  generatedAt: "2026-03-04T06:05:00.000Z",
  status: null,
  counts: {
    tasks: {
      total: 0,
      open: 0,
      pending: 0,
      ready: 0,
      running: 0,
      merged: 0,
      finished: 0,
      parked: 0,
      superseded: 0,
      cancelled: 0,
    },
    records: { total: 0, live: 0, agents: 0, taskRecords: 0, goalRecords: 0 },
    transcripts: { total: 0, live: 0 },
    concerns: { open: 2, openDebt: 1, recorded: 3 },
    steers: { total: 2, waiting: 1, routed: 0, answered: 1, processed: 0 },
  },
  delivery: {
    hasFile: true,
    known: true,
    total: 1,
    satisfied: 1,
    planned: 0,
    tbd: 0,
    epic: 0,
    unnamed: 0,
    rows: [],
  },
  spend: {
    harnessCostUsd: 1.5,
    listCostUsd: 2.25,
    harnessCostPerMergedTask: 1.5,
    listCostPerMergedTask: 2.25,
    tokens: 350,
    unpricedTurns: 1,
  },
  work: null,
  activeTasks: [],
  liveAgents: [],
  latestIteration: { iteration: 2, hasSummary: true, hasMetrics: true },
  architect: null,
  stop: null,
  epics: [],
  origins: {},
  summons: {},
};

const baseRecord: RecordView = {
  id: "00010-i2-alpha-implement-r2",
  path: "records/00010-i2-alpha-implement-r2",
  seq: 10,
  iteration: 2,
  slug: "alpha",
  step: "implement",
  round: 2,
  actor: "agent",
  alias: "implementer",
  live: false,
  startedAt: "2026-03-04T10:00:00.000Z",
  endedAt: "2026-03-04T10:55:00.000Z",
};

const endingRecords: RecordView[] = [
  {
    ...baseRecord,
    outcome: {
      summary: "Blocked on shared seam",
      concerns: [],
      forward: [],
      ending: {
        ending: "no-commit",
        why: "blocked",
        note: "Waiting on shared seam",
      },
    },
  },
  {
    ...baseRecord,
    id: "00011-i2-alpha-review-r3",
    path: "records/00011-i2-alpha-review-r3",
    step: "review",
    outcome: {
      summary: "Rejected cache flush",
      concerns: [],
      forward: [],
      ending: {
        ending: "do-not-integrate",
        wrong: "Cache flushes too early",
        wouldHelp: "Flush after commit",
      },
      verdict: "reject",
    },
  },
  {
    ...baseRecord,
    id: "00012-i2-alpha-merge-r3",
    path: "records/00012-i2-alpha-merge-r3",
    step: "merge",
    outcome: {
      summary: "Merged alpha",
      concerns: [],
      forward: [],
      ending: { ending: "integrate", upscope: "Retention metrics" },
    },
  },
];

describe("dashboard web rendering", () => {
  it("renders landing stat card detail links as anchors, not escaped markup", () => {
    const html = renderToStaticMarkup(
      createElement(OverviewStats, { overview }),
    );
    for (const href of [
      "#/concerns",
      "#/steers",
      "#/agents",
      "#/transcripts",
      "#/metrics",
    ]) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).toContain(">open list</a>");
    expect(html).toContain(">transcripts</a>");
    expect(html).not.toContain("&lt;a");
    expect(html).not.toContain("&lt;/a&gt;");
  });

  it("renders markdown images as text without image elements or remote preloads", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: [
          "![remote diagram](https://example.com/x.png)",
          "",
          "![local asset](/vendor/pico.min.css)",
          "",
          "[builder docs](https://example.com/docs) and **bold**",
        ].join("\n"),
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain('rel="preload"');
    expect(html).not.toContain("example.com/x.png");
    expect(html).not.toContain("/vendor/pico.min.css");
    expect(html).toContain("[image: remote diagram]");
    expect(html).toContain("[image: local asset]");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain(
      '<a href="https://example.com/docs">builder docs</a>',
    );
  });

  it("renders readable ending badges in record cards and task detail", () => {
    const [noCommit, doNotIntegrate, integrate] = endingRecords;
    const card = (record: RecordView) =>
      renderToStaticMarkup(createElement(RecordCard, { record }));

    const noCommitHtml = card(noCommit!);
    expect(noCommitHtml).toContain("ending: no-commit");
    expect(noCommitHtml).toContain("why: blocked");
    expect(noCommitHtml).toContain("note: Waiting on shared seam");
    expect(noCommitHtml).toContain("badge-warn");
    expect(noCommitHtml).not.toContain(">failed<");

    const doNotIntegrateHtml = card(doNotIntegrate!);
    expect(doNotIntegrateHtml).toContain("ending: do-not-integrate");
    expect(doNotIntegrateHtml).toContain("wrong: Cache flushes too early");
    expect(doNotIntegrateHtml).toContain("would help: Flush after commit");
    expect(doNotIntegrateHtml).toContain("verdict: reject");
    expect(doNotIntegrateHtml).toContain("badge-failed");

    const integrateHtml = card(integrate!);
    expect(integrateHtml).toContain("ending: integrate");
    expect(integrateHtml).toContain("upscope: Retention metrics");
    expect(integrateHtml).toContain("badge-done");

    const detail: TaskDetailView = {
      goal: "fixture-goal",
      task: {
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
        body: "Alpha body",
        records: [],
      },
      records: endingRecords,
      openConcerns: [],
    };
    const detailHtml = renderToStaticMarkup(
      createElement(TaskDetailContent, {
        slug: "alpha",
        data: detail,
        error: null,
      }),
    );
    expect(detailHtml).toContain("ending: no-commit");
    expect(detailHtml).toContain("note: Waiting on shared seam");
    expect(detailHtml).toContain("ending: do-not-integrate");
    expect(detailHtml).toContain("wrong: Cache flushes too early");
    expect(detailHtml).toContain("would help: Flush after commit");
    expect(detailHtml).toContain("ending: integrate");
    expect(detailHtml).toContain("upscope: Retention metrics");
    expect(detailHtml).toContain("outcome.ending.ending:integrate");
  });
});
