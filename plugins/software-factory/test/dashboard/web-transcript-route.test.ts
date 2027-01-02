import { describe, expect, it } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TranscriptDetail } from "../../src/dashboard/view-types.js";
import { DashboardThemeProvider } from "../../src/dashboard/web/theme.js";
import { TranscriptDetailContent } from "../../src/dashboard/web/transcripts-page.js";

function renderThemed(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(DashboardThemeProvider, null, node),
  );
}

const staleDetail: TranscriptDetail = {
  transcript: {
    id: "launch-1/harness-a/sess-old",
    sessionId: "sess-old",
    harness: "harness-a",
    launchId: "launch-1",
    path: "/sessions/isolation/old.ndjson",
    sizeBytes: 2048,
    mtimeMs: Date.parse("2026-03-04T10:00:00.000Z"),
    updatedAt: "2026-03-04T10:00:00.000Z",
    live: true,
    retained: true,
    records: [],
  },
  lines: [
    {
      index: 0,
      kind: "agent_message_chunk",
      role: "assistant",
      text: "isolation stale frame 1",
      summary: "isolation stale frame 1",
      raw: JSON.stringify({ frame: 1 }),
      rawBytes: 42,
      truncated: false,
    },
    {
      index: 1,
      kind: "agent_message_chunk",
      role: "assistant",
      text: "isolation stale frame 2",
      summary: "isolation stale frame 2",
      raw: JSON.stringify({ frame: 2 }),
      rawBytes: 42,
      truncated: false,
    },
  ],
  requestedLines: 2,
  startOffset: 0,
  bytesRead: 84,
  fileBytes: 2048,
  hasMoreBefore: false,
  matched: 2,
};

function renderDetail(overrides: {
  id?: string;
  data?: TranscriptDetail | null;
  error?: string | null;
  loading?: boolean;
}): string {
  return renderThemed(
    createElement(TranscriptDetailContent, {
      id: overrides.id ?? staleDetail.transcript.id,
      data: overrides.data === undefined ? staleDetail : overrides.data,
      error: overrides.error ?? null,
      loading: overrides.loading ?? false,
      lines: 2,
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
}

function expectNoStaleTranscript(html: string): void {
  expect(html).not.toContain("sess-old");
  expect(html).not.toContain("isolation stale frame 1");
  expect(html).not.toContain("isolation stale frame 2");
  expect(html).not.toContain("/sessions/isolation/old.ndjson");
  expect(html).not.toContain("2 requested · 2 shown · 2 matched");
}

describe("transcript route isolation", () => {
  it("hides stale meta and lines when the requested id is missing and an error is present", () => {
    const html = renderDetail({
      id: "launch-1/harness-a/sess-missing",
      data: staleDetail,
      error: "missing transcript",
      loading: false,
    });
    expectNoStaleTranscript(html);
    expect(html).toContain('role="alert"');
    expect(html).toContain("missing transcript");
  });

  it("shows a spinner instead of stale meta or lines while loading a different id", () => {
    const html = renderDetail({
      id: "launch-1/harness-a/sess-other",
      data: staleDetail,
      error: null,
      loading: true,
    });
    expect(html).toContain("Loading…");
    expectNoStaleTranscript(html);
  });

  it("keeps matching meta and lines visible without a spinner while loading the same id", () => {
    const html = renderDetail({
      id: staleDetail.transcript.id,
      data: staleDetail,
      error: null,
      loading: true,
    });
    expect(html).not.toContain("Loading…");
    expect(html).toContain('aria-label="Transcript lines"');
    expect(html).toContain("isolation stale frame 1");
    expect(html).toContain("isolation stale frame 2");
    expect(html).toContain("/sessions/isolation/old.ndjson");
    expect(html).toContain("2 requested · 2 shown · 2 matched");
  });
});
