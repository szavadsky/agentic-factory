import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  RecordView,
  TaskDetailView,
  TaskView,
} from "../../src/dashboard/view-types.js";
import { TaskDetailContent } from "../../src/dashboard/web/task-detail-page.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

const alphaTask: TaskView = {
  slug: "alpha",
  title: "Alpha task",
  status: "merged",
  statusGroup: "merged",
  kind: "development",
  type: "development",
  epic: "core",
  milestone: "m1",
  source: "m1",
  deps: ["beta", "external-dep"],
  dependents: ["gamma"],
  missingDeps: ["external-dep"],
  relatedIntentSlugs: ["SlugAlpha", "SharedSlug"],
  concerns: ["c-111"],
  fixes: ["f-222"],
  base: "beta",
  tier: "heavy",
  advisory: true,
  flow: "implement-review",
  order: 2,
  replaces: ["old-alpha"],
  design: ["Design Alpha"],
  envNotes: ["Node 20"],
  round: 2,
  turns: 3,
  file: "tasks/alpha.md",
  body: "**alpha** body text",
  commit: "abcdef1234567890",
  record: "records/00010-i2-alpha-implement-r2",
  cause: { kind: "blocked", detail: "waiting" },
  parseError: "bad frontmatter",
  records: [],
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
  outcome: {
    summary: "Implemented alpha",
    concerns: [],
    forward: [],
    ending: { ending: "integrate" },
  },
};

const reviewRecord: RecordView = {
  ...baseRecord,
  id: "00011-i2-alpha-review-r3",
  path: "records/00011-i2-alpha-review-r3",
  seq: 11,
  step: "review",
  round: 3,
  alias: "codereviewer",
  outcome: {
    summary: "Reviewed alpha",
    concerns: [],
    forward: [],
    verdict: "approve",
    ending: { ending: "integrate" },
  },
};

const openConcerns: TaskDetailView["openConcerns"] = [
  {
    id: "c-debt",
    kind: "debt",
    text: "Need cleanup pass",
    evidence: "src/a.ts",
    source: "alpha implement r2",
    record: "records/00010-i2-alpha-implement-r2",
  },
  {
    id: "c-risk",
    kind: "risk",
    text: "Race condition on restart",
    evidence: "src/b.ts",
    source: "architect review r2",
  },
];

function makeDetail(
  overrides: {
    task?: Partial<TaskView>;
    records?: RecordView[];
    openConcerns?: TaskDetailView["openConcerns"];
  } = {},
): TaskDetailView {
  return {
    goal: "fixture-goal",
    task: { ...alphaTask, ...overrides.task },
    records: overrides.records ?? [baseRecord, reviewRecord],
    openConcerns: overrides.openConcerns ?? openConcerns,
  };
}

function renderDetail(
  options: {
    slug?: string;
    data?: TaskDetailView | null;
    error?: string | null;
    loading?: boolean;
    recordQuery?: string;
    concernQuery?: string;
  } = {},
): string {
  const data = "data" in options ? (options.data ?? null) : makeDetail();
  return renderThemed(
    createElement(TaskDetailContent, {
      slug: options.slug ?? "alpha",
      data,
      error: options.error ?? null,
      loading: options.loading ?? false,
      recordQuery: options.recordQuery ?? "",
      onRecordQueryChange: () => {},
      concernQuery: options.concernQuery ?? "",
      onConcernQueryChange: () => {},
    }),
  );
}

describe("dashboard task detail page", () => {
  it("renders task metadata, description, records and concerns on Ant Design", () => {
    const html = renderDetail();
    expect(html).toContain("ant-card");
    expect(html).toContain('href="#/tasks"');
    expect(html).toContain("← Tasks");
    expect(html).toContain("Alpha task");
    expect(html).toContain("merged");
    expect(html).toContain("ant-tag-success");
    expect(html).toContain("development");
    expect(html).toContain("milestone: m1");
    expect(html).toContain("epic: core");
    expect(html).toContain("round 2");
    expect(html).toContain("3 turns");
    expect(html).toContain("advisory");
    expect(html).toContain("tasks/alpha.md");
    expect(html).toContain("source m1");
    expect(html).toContain('href="#/records/00010-i2-alpha-implement-r2"');
    expect(html).toContain("abcdef1234567890");
    expect(html).toContain("blocked: waiting");
    expect(html).toContain("Task file: bad frontmatter");
    expect(html).toContain('href="#/tasks/beta"');
    expect(html).toContain("external-dep (missing)");
    expect(html).toContain('href="#/tasks/gamma"');
    expect(html).toContain("SlugAlpha");
    expect(html).toContain("c-111");
    expect(html).toContain("f-222");
    expect(html).toContain("order 2");
    expect(html).toContain("Replaces:");
    expect(html).toContain("old-alpha");
    expect(html).toContain("Design:");
    expect(html).toContain("Design Alpha");
    expect(html).toContain("Env notes:");
    expect(html).toContain("Node 20");
    expect(html).toContain("Base task:");
    expect(html).toContain("<strong>alpha</strong> body text");
    expect(html).toContain("Agent outcomes and records");
    expect(html).toContain("2/2");
    expect(html).toContain("2 agent turn(s) · 2 record(s)");
    expect(html).toContain("Implemented alpha");
    expect(html).toContain("Reviewed alpha");
    expect(html).toContain("ending: integrate");
    expect(html).toContain("verdict: approve");
    expect(html).toContain(
      'placeholder="step:review outcome.verdict:approve outcome.status:done outcome.ending.ending:integrate"',
    );
    expect(html).toContain("Open concerns raised in this task");
    expect(html).toContain("Need cleanup pass");
    expect(html).toContain("Race condition on restart");
    expect(html).toContain("src/a.ts");
    expect(html).toContain("evidence:");
    expect(html).toContain("ant-tag-gold");
    expect(html).toContain("ant-tag-orange");
    expect(html).toContain('placeholder="kind:debt source:architect"');

    const noBody = renderDetail({
      data: makeDetail({ task: { body: "" } }),
    });
    expect(noBody).toContain("No task description on disk.");

    const noConcerns = renderDetail({
      data: makeDetail({ openConcerns: [] }),
    });
    expect(noConcerns).not.toContain("Open concerns raised in this task");

    const noRecords = renderDetail({
      data: makeDetail({ records: [] }),
    });
    expect(noRecords).toContain("0/0");
    expect(noRecords).toContain("No records for this task yet.");
  });

  it("renders long task titles in full as an h1 in the card body", () => {
    const longTitle = `${"A very long task title that must not be clipped ".repeat(6)}END OF TITLE`;
    const html = renderDetail({
      data: makeDetail({ task: { title: longTitle } }),
    });

    const firstBodyStart = html.indexOf('class="ant-card-body"');
    expect(firstBodyStart).toBeGreaterThan(-1);

    const beforeBody = html.slice(0, firstBodyStart);
    expect(beforeBody).not.toContain(longTitle);

    for (const [, headTitleContent] of html.matchAll(
      /class="ant-card-head-title"[^>]*>([\s\S]*?)<\/div>/g,
    )) {
      expect(headTitleContent).not.toContain(longTitle);
    }

    const secondBodyStart = html.indexOf(
      'class="ant-card-body"',
      firstBodyStart + 1,
    );
    const cardBody = html.slice(
      firstBodyStart,
      secondBodyStart === -1 ? html.length : secondBodyStart,
    );
    expect(cardBody).toMatch(
      new RegExp(`<h1\\b[^>]*>\\s*${longTitle}\\s*</h1>`),
    );
  });

  it("filters task records by field, regex and full text and reports invalid queries", () => {
    const field = renderDetail({ recordQuery: "step:review" });
    expect(field).toContain("1/2");
    expect(field).toContain("Reviewed alpha");
    expect(field).not.toContain("Implemented alpha");

    const regex = renderDetail({ recordQuery: "step:/^impl/" });
    expect(regex).toContain("1/2");
    expect(regex).toContain("Implemented alpha");
    expect(regex).not.toContain("Reviewed alpha");

    const fullText = renderDetail({ recordQuery: "Reviewed" });
    expect(fullText).toContain("1/2");
    expect(fullText).toContain("Reviewed alpha");
    expect(fullText).not.toContain("Implemented alpha");

    const mismatch = renderDetail({ recordQuery: "step:rev" });
    expect(mismatch).toContain("0/2");
    expect(mismatch).toContain("No records match this search.");

    const invalid = renderDetail({ recordQuery: "/[bad/" });
    expect(invalid).toContain('role="alert"');
    expect(invalid).toContain("0/2");
  });

  it("filters task open concerns by field, regex and full text and reports invalid queries", () => {
    const field = renderDetail({ concernQuery: "kind:debt" });
    expect(field).toContain("1/2");
    expect(field).toContain("Need cleanup pass");
    expect(field).not.toContain("Race condition on restart");

    const regex = renderDetail({ concernQuery: "text:/cleanup/i" });
    expect(regex).toContain("1/2");
    expect(regex).toContain("Need cleanup pass");
    expect(regex).not.toContain("Race condition on restart");

    const fullText = renderDetail({ concernQuery: "race condition" });
    expect(fullText).toContain("1/2");
    expect(fullText).toContain("Race condition on restart");
    expect(fullText).not.toContain("Need cleanup pass");

    const sourceRegex = renderDetail({ concernQuery: "source:/architect/" });
    expect(sourceRegex).toContain("1/2");
    expect(sourceRegex).toContain("Race condition on restart");
    expect(sourceRegex).not.toContain("Need cleanup pass");

    const mismatch = renderDetail({ concernQuery: "kind:debtx" });
    expect(mismatch).toContain("0/2");
    expect(mismatch).toContain("No open concerns match this search.");

    const invalid = renderDetail({ concernQuery: "/[bad/" });
    expect(invalid).toContain('role="alert"');
    expect(invalid).toContain("0/2");
  });

  it("renders task detail loading, missing and poll-error states", () => {
    const loading = renderDetail({ data: null, loading: true });
    expect(loading).toContain("Loading…");

    const missing = renderDetail({
      slug: "ghost",
      data: {
        goal: "fixture-goal",
        task: null,
        records: [],
        openConcerns: [],
      },
    });
    expect(missing).toContain('role="alert"');
    expect(missing).toContain("task &quot;ghost&quot; not found");
    expect(missing).toContain('href="#/tasks"');
    expect(missing).toContain("Back to tasks");

    const slugMismatchError = renderDetail({
      slug: "ghost",
      error: "task not found",
    });
    expect(slugMismatchError).toContain('role="alert"');
    expect(slugMismatchError).toContain("Back to tasks");
    expect(slugMismatchError).not.toContain("Alpha task");

    const slugMismatchLoading = renderDetail({
      slug: "beta",
      loading: true,
    });
    expect(slugMismatchLoading).toContain("Loading…");
    expect(slugMismatchLoading).not.toContain("Alpha task");

    const pollError = renderDetail({ error: "poll failed" });
    expect(pollError).toContain('role="alert"');
    expect(pollError).toContain("poll failed");
    expect(pollError).toContain("Alpha task");
  });
});
