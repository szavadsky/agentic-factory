import { describe, expect, it, setDefaultTimeout } from "bun:test";
import path from "node:path";
import {
  classifyErrorText,
  classifyZeroUsageTurn,
} from "../../src/harness/acpx/classify.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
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
