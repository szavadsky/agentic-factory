import { describe, expect, it, setDefaultTimeout } from "bun:test";
import path from "node:path";
import {
  classifyAcpxTurn,
  classifyErrorText,
  classifyZeroUsageTurn,
} from "../../src/harness/acpx/classify.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import type { AcpxTurnSummary } from "../../src/harness/acpx/types.js";
import type { PoolLatch, Stop } from "../../src/harness/types.js";
import { zeroUsage } from "../../src/harness/usage.js";
import { createAcpxStub } from "./acpx-stub.js";
if (process.platform === "win32") setDefaultTimeout(60_000);
describe("acpx classifyErrorText", () => {
  it("keeps a bare abort text a cancel while a socket abort stays network", () => {
    // The transport branch sits above the abort branch, so the abort branch
    // only fires for text without a transport token.
    expect(classifyErrorText("Request aborted")).toEqual({ kind: "cancelled" });
    expect(
      classifyErrorText("ECONNABORTED: The operation was aborted"),
    ).toEqual({
      kind: "infra",
      cause: "network",
      details: "ECONNABORTED: The operation was aborted",
    });
  });

  const errorTextCases: ReadonlyArray<{
    text: string;
    cause: "overflow" | "quota";
  }> = [
    { text: "insufficient context window", cause: "overflow" },
    { text: "exceeded your context window", cause: "overflow" },
    { text: "exceeded your token limit", cause: "overflow" },
    { text: "429 context length exceeded", cause: "overflow" },
    { text: "rate limit: maximum context length", cause: "overflow" },
    { text: "insufficient balance", cause: "quota" },
    { text: "quota exceeded", cause: "quota" },
    { text: "429 Too Many Requests", cause: "quota" },
    { text: "billing hard limit reached", cause: "quota" },
  ];

  it.each(errorTextCases)(
    "D10: classifies error text %p as $cause",
    ({ text, cause }) => {
      expect(classifyErrorText(text)).toMatchObject({ kind: "infra", cause });
    },
  );
});

describe("acpx classifyZeroUsageTurn D10", () => {
  const zeroSummary = (
    text: string,
    adapterError?: AcpxTurnSummary["adapterError"],
  ): AcpxTurnSummary => ({
    text,
    usage: zeroUsage(),
    errors: [],
    ...(adapterError ? { adapterError } : {}),
  });

  const cases: ReadonlyArray<{
    label: string;
    summary: AcpxTurnSummary;
    cause: "rate" | "overflow" | "quota";
  }> = [
    {
      label: "billing prose reply",
      summary: zeroSummary("Updated the billing module"),
      cause: "rate",
    },
    {
      label: "bare billing word",
      summary: zeroSummary("billing"),
      cause: "rate",
    },
    {
      label: "429 prose reply",
      summary: zeroSummary("Fixed issue 429 in router"),
      cause: "rate",
    },
    {
      label: "bare 429",
      summary: zeroSummary("429"),
      cause: "rate",
    },
    {
      label: "bare 402",
      summary: zeroSummary("402"),
      cause: "rate",
    },
    {
      label: "429 Too Many Requests without adapterError",
      summary: zeroSummary("429 Too Many Requests"),
      cause: "rate",
    },
    {
      label: "insufficient context window",
      summary: zeroSummary("insufficient context window"),
      cause: "overflow",
    },
    {
      label: "exceeded your context window",
      summary: zeroSummary("exceeded your context window"),
      cause: "overflow",
    },
    {
      label: "explicit usage limit text",
      summary: zeroSummary("Free usage limit reached"),
      cause: "quota",
    },
    {
      label: "explicit insufficient balance text",
      summary: zeroSummary("insufficient balance"),
      cause: "quota",
    },
    {
      label: "429 adapterError metadata",
      summary: zeroSummary(
        "exceeded retry limit, last status: 429 Too Many Requests",
        {
          code: 429,
          message: "Reconnecting... 5/5",
          data: {
            details: "exceeded retry limit, last status: 429 Too Many Requests",
          },
        },
      ),
      cause: "quota",
    },
  ];

  it.each(cases)("D10: $label yields $cause", ({ summary, cause }) => {
    expect(classifyZeroUsageTurn(summary)).toMatchObject({
      kind: "infra",
      cause,
    });
  });

  it.each(["Updated the billing module", "Got HTTP 429 from upstream service"])(
    "does not latch the pool when a zero-usage reply only mentions %p",
    async (reply) => {
      const stub = createAcpxStub({
        modelBehaviors: {
          "fake-host/primary": { reply },
        },
      });
      const deadStops: Stop[] = [];
      const pool: PoolLatch = {
        live: () => deadStops.length === 0,
        dead: (stop) => {
          deadStops.push(stop);
        },
      };
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-b",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx: { agent: "agent-b", usage: { cache: true } },
        retry: { retries: 0 },
      });
      try {
        const result = await harness.turn({
          model: { id: "fake-host/primary" },
          cwd: path.dirname(stub.binary),
          prompt: "task prompt",
          timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 },
          pool,
        });
        expect(result.stop).toEqual({
          kind: "infra",
          cause: "rate",
          details: reply,
        });
        expect(deadStops).toEqual([]);
      } finally {
        stub.cleanup();
      }
    },
  );
});

describe("acpx transcript tool errors", () => {
  function feed(lines: unknown[]): AcpxTurnSummary {
    const parser = new AcpxTranscriptParser();
    for (const line of lines) parser.feedLine(JSON.stringify(line));
    return parser.result();
  }

  it("ignores an agent fs error and classifies the completed turn done", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 2, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done text" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "fs/read_text_file",
        params: { sessionId: "s", path: "/missing/task.md" },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        error: {
          code: -32002,
          message: "Resource not found: file:///missing/task.md",
          data: { uri: "file:///missing/task.md" },
        },
      },
      { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } },
    ]);
    expect(summary.errors).toEqual([]);
    expect(summary.stopReason).toBe("end_turn");
    expect(summary.text).toBe("done text");
    expect(
      classifyAcpxTurn({ summary, code: 0, signal: null, timedOut: false }),
    ).toEqual({ kind: "done" });
  });

  it("collects a later prompt error on the same id after the tool error", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 2, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "fs/read_text_file",
        params: { sessionId: "s", path: "/missing/task.md" },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32002, message: "tool exploded" },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32000, message: "prompt exploded" },
      },
    ]);
    expect(summary.errors).toEqual([
      { code: -32000, message: "prompt exploded" },
    ]);
  });

  it("ignores errors answering each client request method", () => {
    for (const method of [
      "session/request_permission",
      "fs/read_text_file",
      "fs/write_text_file",
      "terminal/create",
      "terminal/output",
      "terminal/wait_for_exit",
      "terminal/kill",
      "terminal/release",
      "terminal/cancel",
      "elicitation/create",
      "mcp/message",
    ]) {
      const summary = feed([
        { jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} },
        { jsonrpc: "2.0", id: 1, method, params: {} },
        {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: `${method} failed` },
        },
        { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } },
      ]);
      expect(summary.errors).toEqual([]);
      expect(summary.stopReason).toBe("end_turn");
    }
  });

  it("still collects a top-level null-id acpx error", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} },
      { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } },
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "acpx exploded" },
      },
    ]);
    expect(summary.errors).toEqual([
      { code: -32603, message: "acpx exploded" },
    ]);
  });
});
