import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReportsView } from "../../src/dashboard/view-types.js";
import { ReportsContent } from "../../src/dashboard/web/reports-page.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

const view: ReportsView = {
  reports: [
    {
      name: "2026-03-04T10-10-00.000Z-agent.md",
      kind: "agent",
      at: "2026-03-04T10:10:00.000Z",
      path: "reports/2026-03-04T10-10-00.000Z-agent.md",
      body: "alpha landed; review pending\n",
      tasks: ["alpha", "beta"],
      concerns: [],
      records: ["00004-i1-alpha-review-r2"],
    },
    {
      name: "2026-03-04T10-00-00.000Z.md",
      kind: "mechanical",
      at: "2026-03-04T10:00:00.000Z",
      path: "reports/2026-03-04T10-00-00.000Z.md",
      trigger: "schedule",
      body: "# Report fixture-goal\n\nIteration 2 summary text.\n",
      tasks: ["alpha"],
      concerns: ["00002-i1-alpha-implement-r1#1"],
      records: ["00002-i1-alpha-implement-r1"],
    },
  ],
  query: "kind:agent",
};

describe("dashboard reports page rendering", () => {
  it("renders both series, search, filters and links to tasks, concerns and turns", () => {
    const html = renderThemed(
      createElement(ReportsContent, {
        data: view,
        error: null,
        loading: false,
        query: "kind:agent",
        onQueryChange: () => {},
      }),
    );
    expect(html).toContain("Reports");
    expect(html).toContain("kind:agent trigger:trouble alpha");
    expect(html).toContain("2 · kind:agent");
    expect(html).toContain("mechanical");
    expect(html).toContain("agent");
    expect(html).toContain("schedule");
    expect(html).toContain("alpha landed; review pending");
    expect(html).toContain("Iteration 2 summary text.");
    expect(html).toContain('href="#/tasks/alpha"');
    expect(html).toContain('href="#/tasks/beta"');
    expect(html).toContain(
      'href="#/concerns?q=00002-i1-alpha-implement-r1%231"',
    );
    expect(html).toContain('href="#/records/00002-i1-alpha-implement-r1"');
    expect(html).toContain('href="#/records/00004-i1-alpha-review-r2"');
    expect(html).toContain('aria-label="Reports rows"');
  });

  it("renders the loading, error and empty states", () => {
    const loadingHtml = renderThemed(
      createElement(ReportsContent, {
        data: null,
        error: null,
        loading: true,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(loadingHtml).toContain("Loading");

    const errorHtml = renderThemed(
      createElement(ReportsContent, {
        data: null,
        error: "boom",
        loading: false,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain("boom");

    const emptyHtml = renderThemed(
      createElement(ReportsContent, {
        data: { reports: [] },
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(emptyHtml).toContain("No reports match this search.");
  });
});
