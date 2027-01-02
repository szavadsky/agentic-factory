import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AgentsView,
  RecordsListView,
  RecordView,
  SteersView,
  TranscriptDetail,
  TranscriptListView,
} from "../../src/dashboard/view-types.js";
import { AgentsContent } from "../../src/dashboard/web/agents-page.js";
import {
  RecordDetailContent,
  RecordsContent,
} from "../../src/dashboard/web/record-detail-page.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";
import {
  TranscriptDetailContent,
  TranscriptsContent,
  resolveDisplayedTail,
} from "../../src/dashboard/web/transcripts-page.js";
import { SteersContent } from "../../src/dashboard/web/triage-pages.js";
import { isScrollNearBottom } from "../../src/dashboard/web/virtual-table.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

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

const sampleTranscript = {
  id: "launch-1/harness-a/sess-1",
  sessionId: "sess-1",
  harness: "harness-a",
  launchId: "launch-1",
  path: "/sessions/launch-1/sess-1.ndjson",
  sizeBytes: 2048,
  mtimeMs: Date.parse("2026-03-04T10:00:00.000Z"),
  updatedAt: "2026-03-04T10:00:00.000Z",
  live: true,
  retained: true,
  records: [],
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

describe("dashboard agents, transcripts, records and steers pages", () => {
  it("renders agents page tabs, role chips, collapse groups and virtual all-turns table", () => {
    const goalRecord: RecordView = {
      ...baseRecord,
      id: "00001-i1-pm-r1",
      path: "records/00001-i1-pm-r1",
      seq: 1,
      iteration: 1,
      slug: undefined,
      step: "pm",
      alias: "pm",
      live: true,
      transcriptId: "launch-1/harness-a/sess-pm",
      outcome: {
        summary: "Triaged queue",
        concerns: [],
        forward: [],
      },
    };
    const baseGoal = {
      id: goalRecord.id,
      flow: "goal" as const,
      role: "pm",
      transcriptId: goalRecord.transcriptId,
      record: goalRecord,
    };
    const agents: AgentsView = {
      roles: [
        { role: "pm", count: 1, live: 1 },
        { role: "implementer", count: 1, live: 0 },
      ],
      outsideTaskFlow: [baseGoal],
      live: [baseGoal],
      agents: [
        baseGoal,
        {
          id: baseRecord.id,
          flow: "task",
          role: "implementer",
          taskSlug: "alpha",
          record: endingRecords[2]!,
        },
      ],
    };

    const outsideHtml = renderThemed(
      createElement(AgentsContent, {
        data: agents,
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
        tab: "outside",
        onTabChange: () => {},
      }),
    );
    expect(outsideHtml).toContain("pm · 1 (1 live)");
    expect(outsideHtml).toContain("Outside task flows (1)");
    expect(outsideHtml).toContain("Live agents (1)");
    expect(outsideHtml).toContain("All agent turns (2)");
    expect(outsideHtml).toContain("ant-tabs");
    expect(outsideHtml).toContain("ant-collapse");
    expect(outsideHtml).toContain("Triaged queue");
    expect(outsideHtml).toContain('href="#/records/00001-i1-pm-r1"');
    expect(outsideHtml).toContain(
      'href="#/transcripts/launch-1%2Fharness-a%2Fsess-pm"',
    );

    const allHtml = renderThemed(
      createElement(AgentsContent, {
        data: agents,
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
        tab: "all",
        onTabChange: () => {},
      }),
    );
    expect(allHtml).toContain('aria-label="All agent turns rows"');
    expect(allHtml).toContain('href="#/tasks/alpha"');
    expect(allHtml).toContain("ending: integrate");
    expect(allHtml).toContain("ant-tag-processing");

    const errorHtml = renderThemed(
      createElement(AgentsContent, {
        data: agents,
        error: "invalid regex",
        loading: false,
        query: "/[bad",
        onQueryChange: () => {},
        tab: "outside",
        onTabChange: () => {},
      }),
    );
    expect(errorHtml.match(/role="alert"/g)?.length).toBe(1);
    expect(errorHtml).toContain("invalid regex");
  });

  it("renders transcripts list and virtualized tail viewer with paused indicator", () => {
    const summary = {
      ...sampleTranscript,
      taskSlug: "alpha",
      step: "implement",
      alias: "implementer",
      iteration: 2,
      round: 1,
      records: [
        {
          id: baseRecord.id,
          path: baseRecord.path,
          slug: "alpha",
          step: "implement",
          iteration: 2,
          round: 1,
          live: true,
        },
      ],
    };
    const listView: TranscriptListView = { transcripts: [summary] };
    const listHtml = renderThemed(
      createElement(TranscriptsContent, {
        data: listView,
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(listHtml).toContain('aria-label="Transcript rows"');
    expect(listHtml).toContain("sess-1");
    expect(listHtml).toContain("launch-1");
    expect(listHtml).toContain('href="#/tasks/alpha"');
    expect(listHtml).toContain('href="#/records/00010-i2-alpha-implement-r2"');
    expect(listHtml).toContain("2.0 KiB");

    const lines = Array.from({ length: 200 }, (_, index) => ({
      index,
      kind: index === 0 ? "tool_call" : "agent_message_chunk",
      role: index === 0 ? "tool" : "assistant",
      text: `frame line ${index + 1}`,
      summary: `frame line ${index + 1}`,
      raw: JSON.stringify({ index }),
      rawBytes: 120,
      truncated: index === 1,
    }));
    const detail: TranscriptDetail = {
      transcript: summary,
      lines,
      requestedLines: 200,
      startOffset: 512,
      bytesRead: 4096,
      fileBytes: 8192,
      hasMoreBefore: true,
      matched: 200,
    };
    const detailHtml = renderThemed(
      createElement(TranscriptDetailContent, {
        id: summary.id,
        data: detail,
        error: null,
        loading: false,
        lines: 200,
        onLinesChange: () => {},
        query: "",
        onQueryChange: () => {},
        livePoll: true,
        onLivePollChange: () => {},
        followTail: false,
        onFollowTailChange: () => {},
        onReload: () => {},
      }),
    );
    expect(detailHtml).toContain('aria-label="Transcript lines"');
    expect(detailHtml).toContain("Jump to latest");
    expect(detailHtml).toContain("scroll paused while reading earlier lines");
    expect(detailHtml).toContain("200 requested · 200 shown · 200 matched");
    expect(detailHtml).toContain("older lines exist before this window");
    expect(detailHtml).toContain("truncated (120 B)");
    expect(detailHtml).toContain('href="#/transcripts"');
    expect(detailHtml).toContain(summary.path);
  });

  it("renders records and steers pages on Ant Design including error and filter states", () => {
    const recordsView: RecordsListView = { records: endingRecords };
    const recordsHtml = renderThemed(
      createElement(RecordsContent, {
        data: recordsView,
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(recordsHtml).toContain("All records");
    expect(recordsHtml).toContain('aria-label="All records rows"');
    expect(recordsHtml).toContain("ending: integrate");
    expect(recordsHtml).toContain(
      'href="#/records/00010-i2-alpha-implement-r2"',
    );

    const recordDetailHtml = renderThemed(
      createElement(RecordDetailContent, {
        id: "00011-i2-alpha-review-r3",
        data: recordsView,
        error: null,
        loading: false,
      }),
    );
    expect(recordDetailHtml).toContain("Record 00011-i2-alpha-review-r3");
    expect(recordDetailHtml).toContain("verdict: reject");

    const missingRecordHtml = renderThemed(
      createElement(RecordDetailContent, {
        id: "missing-id",
        data: recordsView,
        error: null,
        loading: false,
      }),
    );
    expect(missingRecordHtml).toContain('role="alert"');
    expect(missingRecordHtml).toContain("missing-id");

    const steersView: SteersView = {
      steers: [
        {
          id: "s-1",
          state: "waiting",
          route: "task",
          taskSlug: "alpha",
          record: "records/00010-i2-alpha-implement-r2",
        },
        {
          id: "s-2",
          state: "answered",
          route: { architect: "iter-2" },
          answer: "keep API stable",
        },
      ],
    };
    const steersHtml = renderThemed(
      createElement(SteersContent, {
        data: steersView,
        error: null,
        loading: false,
        query: "",
        onQueryChange: () => {},
      }),
    );
    expect(steersHtml).toContain("2/2");
    expect(steersHtml).toContain('aria-label="Steers rows"');
    expect(steersHtml).toContain("architect: iter-2");
    expect(steersHtml).toContain("keep API stable");
    expect(steersHtml).toContain('href="#/tasks/alpha"');

    const filteredSteersHtml = renderThemed(
      createElement(SteersContent, {
        data: steersView,
        error: null,
        loading: false,
        query: "state:waiting",
        onQueryChange: () => {},
      }),
    );
    expect(filteredSteersHtml).toContain("1/2");
    expect(filteredSteersHtml).toContain("s-1");
    expect(filteredSteersHtml).not.toContain("keep API stable");

    const invalidSteersHtml = renderThemed(
      createElement(SteersContent, {
        data: steersView,
        error: null,
        loading: false,
        query: "/[bad/",
        onQueryChange: () => {},
      }),
    );
    expect(invalidSteersHtml).toContain('role="alert"');
    expect(invalidSteersHtml).toContain("0/2");
  });

  it("detects when a transcript tail holder is near the bottom edge", () => {
    const near = (scrollTop: number) =>
      isScrollNearBottom({ scrollTop, scrollHeight: 2000, clientHeight: 560 });
    expect(near(1440)).toBe(true);
    expect(near(1380)).toBe(true);
    expect(near(1300)).toBe(false);
  });
});

describe("transcript live-tail window stability", () => {
  it("keeps viewed frames stable across rolling live-tail appends until resumed", () => {
    const makeWindow = (
      firstFrame: number,
      count: number,
      opts?: { requestedLines?: number; query?: string; id?: string },
    ): TranscriptDetail => ({
      transcript: {
        ...sampleTranscript,
        id: opts?.id ?? sampleTranscript.id,
        sizeBytes: (firstFrame + count - 1) * 10,
      },
      lines: Array.from({ length: count }, (_, index) => ({
        index,
        kind: "agent_message_chunk",
        role: "assistant",
        text: `frame ${firstFrame + index}`,
        summary: `frame ${firstFrame + index}`,
        raw: JSON.stringify({ frame: firstFrame + index }),
        rawBytes: 10,
        truncated: false,
      })),
      requestedLines: opts?.requestedLines ?? count,
      startOffset: (firstFrame - 1) * 10,
      bytesRead: count * 10,
      fileBytes: (firstFrame + count - 1) * 10,
      hasMoreBefore: firstFrame > 1,
      matched: count,
      ...(opts?.query === undefined ? {} : { query: opts.query }),
    });

    const initial = makeWindow(1, 100);
    const following = resolveDisplayedTail(
      { displayed: null, pendingReloadFrom: undefined },
      initial,
      true,
    );
    expect(following.displayed).toBe(initial);

    const paused = resolveDisplayedTail(following, initial, false);
    const after10 = resolveDisplayedTail(paused, makeWindow(11, 100), false);
    expect(after10.displayed).toBe(initial);
    expect(after10.displayed?.lines[0]?.summary).toBe("frame 1");
    expect(after10.displayed?.lines[99]?.summary).toBe("frame 100");
    expect(after10.displayed?.startOffset).toBe(0);

    const drifted = makeWindow(161, 100);
    const afterDrift = resolveDisplayedTail(after10, drifted, false);
    expect(afterDrift.displayed).toBe(initial);
    expect(resolveDisplayedTail(afterDrift, null, false).displayed).toBe(
      initial,
    );

    const expanded = makeWindow(61, 200, { requestedLines: 200 });
    const afterExpand = resolveDisplayedTail(afterDrift, expanded, false);
    expect(afterExpand.displayed).toBe(expanded);
    const expandedPoll = makeWindow(71, 200, { requestedLines: 200 });
    expect(
      resolveDisplayedTail(afterExpand, expandedPoll, false).displayed,
    ).toBe(expanded);

    const filtered = makeWindow(1, 20, { requestedLines: 200, query: "err" });
    const afterFilter = resolveDisplayedTail(afterExpand, filtered, false);
    expect(afterFilter.displayed).toBe(filtered);
    const filteredPoll = makeWindow(2, 20, {
      requestedLines: 200,
      query: "err",
    });
    expect(
      resolveDisplayedTail(afterFilter, filteredPoll, false).displayed,
    ).toBe(filtered);

    const other = makeWindow(1, 50, { id: "launch-1/harness-a/sess-other" });
    expect(resolveDisplayedTail(afterFilter, other, false).displayed).toBe(
      other,
    );

    const pending = resolveDisplayedTail(afterDrift, drifted, false, true);
    expect(pending.displayed).toBe(initial);
    const reloaded = makeWindow(171, 100);
    const afterReload = resolveDisplayedTail(pending, reloaded, false);
    expect(afterReload.displayed).toBe(reloaded);
    expect(afterReload.pendingReloadFrom).toBeUndefined();
    const afterReloadPoll = makeWindow(181, 100);
    expect(
      resolveDisplayedTail(afterReload, afterReloadPoll, false).displayed,
    ).toBe(reloaded);

    const resumed = resolveDisplayedTail(afterDrift, drifted, true);
    expect(resumed.displayed).toBe(drifted);
    expect(resumed.displayed?.lines[0]?.summary).toBe("frame 161");
    expect(resumed.displayed?.lines[99]?.summary).toBe("frame 260");
  });
});
