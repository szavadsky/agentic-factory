import { theme } from "antd";
import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  ConcernsView,
  OverviewView,
  RecordView,
  TaskDetailView,
} from "../../src/dashboard/view-types.js";
import { Markdown } from "../../src/dashboard/web/components.js";
import { ConcernsContent } from "../../src/dashboard/web/concerns-page.js";
import { OverviewStats } from "../../src/dashboard/web/overview-page.js";
import { RecordCard } from "../../src/dashboard/web/record-view.js";
import { TaskDetailContent } from "../../src/dashboard/web/task-detail-page.js";
import {
  DashboardThemeProvider,
  dashboardThemeConfig,
} from "../../src/dashboard/web/theme.js";
import { handleVirtualHolderKeyDown } from "../../src/dashboard/web/virtual-table.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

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
      renderThemed(createElement(RecordCard, { record }));

    const noCommitHtml = card(noCommit!);
    expect(noCommitHtml).toContain("ending: no-commit");
    expect(noCommitHtml).toContain("why: blocked");
    expect(noCommitHtml).toContain("note: Waiting on shared seam");
    expect(noCommitHtml).toContain("ant-tag-warning");
    expect(noCommitHtml).not.toContain(">failed<");

    const doNotIntegrateHtml = card(doNotIntegrate!);
    expect(doNotIntegrateHtml).toContain("ending: do-not-integrate");
    expect(doNotIntegrateHtml).toContain("wrong: Cache flushes too early");
    expect(doNotIntegrateHtml).toContain("would help: Flush after commit");
    expect(doNotIntegrateHtml).toContain("verdict: reject");
    expect(doNotIntegrateHtml).toContain("ant-tag-error");

    const integrateHtml = card(integrate!);
    expect(integrateHtml).toContain("ending: integrate");
    expect(integrateHtml).toContain("upscope: Retention metrics");
    expect(integrateHtml).toContain("ant-tag-success");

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
    const detailHtml = renderThemed(
      createElement(TaskDetailContent, {
        slug: "alpha",
        data: detail,
        error: null,
        loading: false,
        recordQuery: "",
        onRecordQueryChange: () => {},
        concernQuery: "",
        onConcernQueryChange: () => {},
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

  it("switches Ant Design theme algorithm between light and dark", () => {
    expect(dashboardThemeConfig("light").algorithm).toBe(
      theme.defaultAlgorithm,
    );
    expect(dashboardThemeConfig("dark").algorithm).toBe(theme.darkAlgorithm);
  });

  it("renders concerns page summary, links, filtering, syntax errors and empty state on Ant Design", () => {
    const view: ConcernsView = {
      open: 2,
      openDebt: 1,
      recorded: 5,
      concerns: [
        {
          id: "c-debt",
          kind: "debt",
          text: "Need cleanup pass",
          evidence: "src/a.ts:12",
          source: "architect r1",
          taskSlug: "alpha",
          record: "records/00010-i2-alpha-implement-r2",
        },
        {
          id: "c-risk",
          kind: "risk",
          text: "Race condition on restart",
          source: "review",
        },
      ],
    };

    const render = (
      data: ConcernsView | null,
      query: string,
      error: string | null = null,
    ) =>
      renderThemed(
        createElement(ConcernsContent, {
          data,
          error,
          loading: false,
          query,
          onQueryChange: () => {},
        }),
      );

    const allHtml = render(view, "");
    expect(allHtml).toContain("Open concerns");
    expect(allHtml).toContain("Open debt");
    expect(allHtml).toContain("Recorded concerns");
    expect(allHtml).toContain("2/2");
    expect(allHtml).toContain("c-debt");
    expect(allHtml).toContain("src/a.ts:12");
    expect(allHtml).toContain('href="#/tasks/alpha"');
    expect(allHtml).toContain('href="#/records/00010-i2-alpha-implement-r2"');
    expect(allHtml).toContain(
      'placeholder="kind:debt source:/architect/ c-52f5"',
    );
    expect(allHtml).not.toContain("source:architect ");
    expect(allHtml).toContain('tabindex="0"');
    expect(allHtml).toContain('aria-label="Open concerns rows"');

    const sourceRegexHtml = render(view, "source:/architect/");
    expect(sourceRegexHtml).toContain("1/2");
    expect(sourceRegexHtml).toContain("Need cleanup pass");

    const sourceExactMismatchHtml = render(view, "source:architect");
    expect(sourceExactMismatchHtml).toContain("0/2");

    const debtHtml = render(view, "kind:debt");
    expect(debtHtml).toContain("1/2");
    expect(debtHtml).toContain("Need cleanup pass");
    expect(debtHtml).not.toContain("Race condition on restart");

    const emptyHtml = render(view, "no-such-concern");
    expect(emptyHtml).toContain("0/2");
    expect(emptyHtml).toContain("No matching open concerns.");

    const invalidQueryHtml = render(view, "/[unclosed/");
    expect(invalidQueryHtml).toContain('role="alert"');
    expect(invalidQueryHtml).toContain("0/2");

    const missingHtml = render(null, "", "boom");
    expect(missingHtml).toContain('role="alert"');
    expect(missingHtml).toContain("boom");
  });

  it("scrolls virtual table holder via keyboard and guards boundaries", () => {
    const holder = {
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 560,
    } as HTMLElement;
    const scrolled: number[] = [];
    const dispatch = (
      key: string,
      overrides: {
        shiftKey?: boolean;
        ctrlKey?: boolean;
        target?: EventTarget;
      } = {},
    ) => {
      let prevented = false;
      const handled = handleVirtualHolderKeyDown(
        {
          key,
          altKey: false,
          ctrlKey: overrides.ctrlKey ?? false,
          metaKey: false,
          shiftKey: overrides.shiftKey ?? false,
          target: overrides.target ?? holder,
          currentTarget: holder,
          preventDefault: () => {
            prevented = true;
          },
        },
        (top) => {
          scrolled.push(top);
          holder.scrollTop = top;
        },
      );
      return { handled, prevented, top: holder.scrollTop };
    };

    expect(dispatch("ArrowDown")).toEqual({
      handled: true,
      prevented: true,
      top: 40,
    });
    expect(dispatch("PageDown")).toEqual({
      handled: true,
      prevented: true,
      top: 560,
    });
    expect(dispatch("ArrowUp")).toEqual({
      handled: true,
      prevented: true,
      top: 520,
    });
    expect(dispatch("PageUp")).toEqual({
      handled: true,
      prevented: true,
      top: 0,
    });
    expect(dispatch("ArrowUp")).toEqual({
      handled: false,
      prevented: false,
      top: 0,
    });
    expect(dispatch(" ")).toEqual({
      handled: true,
      prevented: true,
      top: 520,
    });
    expect(dispatch(" ", { shiftKey: true })).toEqual({
      handled: true,
      prevented: true,
      top: 0,
    });
    expect(dispatch("End")).toEqual({
      handled: true,
      prevented: true,
      top: 1440,
    });
    expect(dispatch("End")).toEqual({
      handled: false,
      prevented: false,
      top: 1440,
    });
    expect(dispatch("Home")).toEqual({
      handled: true,
      prevented: true,
      top: 0,
    });
    expect(dispatch(" ", { target: {} as EventTarget })).toEqual({
      handled: false,
      prevented: false,
      top: 0,
    });
    expect(dispatch("ArrowDown", { ctrlKey: true })).toEqual({
      handled: false,
      prevented: false,
      top: 0,
    });
    expect(
      dispatch("ArrowDown", {
        target: { tagName: "INPUT" } as unknown as EventTarget,
      }),
    ).toEqual({
      handled: false,
      prevented: false,
      top: 0,
    });
    expect(scrolled).toEqual([40, 560, 520, 0, 520, 0, 1440, 0]);
  });
});
