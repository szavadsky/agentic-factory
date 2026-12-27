/** What counts as a compaction, and how the next turn proves a silent one. */

import { describe, expect, it } from "bun:test";
import path from "node:path";
import { compactionVerdict } from "../../src/harness/acpx/compaction.js";
import type { CompactionVerdictPatterns } from "../../src/harness/acpx/compaction-types.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import type {
  AcpxCommandResult,
  AcpxTurnSummary,
} from "../../src/harness/acpx/types.js";
import { zeroUsage } from "../../src/harness/usage.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStubOptions } from "./acpx-stub-types.js";

const WORDS: CompactionVerdictPatterns = {
  done: "ompacted: (?<before>[\\d,]+) -> (?<after>[\\d,]+)|^All folded",
  noop: "^Nothing to compact",
  failed: "^Could not compact",
};

function reply(
  summary: Partial<AcpxTurnSummary>,
  result: Partial<AcpxCommandResult> = {},
): AcpxCommandResult {
  return {
    summary: {
      text: "",
      usage: zeroUsage(),
      stopReason: "end_turn",
      errors: [],
      ...summary,
    },
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    stderr: "",
    ...result,
  };
}

describe("compaction verdict", () => {
  const kinds: [string, AcpxCommandResult, string][] = [
    ["an ACP completion", reply({ compaction: "completed" }), "compacted"],
    [
      "an ACP completion whose text says there was nothing",
      reply({ compaction: "completed", text: "Nothing to compact earlier" }),
      "compacted",
    ],
    ["an ACP failure", reply({ compaction: "failed" }), "failed"],
    [
      "an ACP compaction still running at the end",
      reply({ compaction: "in_progress" }),
      "failed",
    ],
    [
      "words with a smaller size",
      reply({ text: "ok\nCompacted: 62,000 -> 9,100" }),
      "compacted",
    ],
    ["words without a size", reply({ text: "All folded." }), "compacted"],
    [
      "a summary larger than its source",
      reply({ text: "Compacted: 62000 -> 74000" }),
      "failed",
    ],
    [
      "nothing to compact in the reply",
      reply({ text: "Nothing to compact (small)" }),
      "noop",
    ],
    [
      "nothing to compact, cut short",
      reply({ text: "Nothing to compact" }, { timedOut: true }),
      "failed",
    ],
    [
      "an ACP error",
      reply(
        {
          errors: [
            {
              message: "Internal error",
              data: { details: "provider unavailable" },
            },
          ],
        },
        { code: 1 },
      ),
      "failed",
    ],
    ["worded failure", reply({ text: "Could not compact: quota" }), "failed"],
    ["a bare end_turn", reply({ text: "Sure, how can I help?" }), "failed"],
    ["a cancelled prompt", reply({ stopReason: "cancelled" }), "failed"],
    [
      "a timeout after the event",
      reply({ compaction: "completed" }, { timedOut: true }),
      "failed",
    ],
  ];
  for (const [name, result, kind] of kinds) {
    it(`reads ${name} as ${kind}`, () => {
      expect(compactionVerdict(result, WORDS).kind as string).toBe(kind);
    });
  }

  it("matches an error's own words before calling it a failure", () => {
    const result = reply(
      {
        errors: [
          { message: "Internal error", data: { details: "session too small" } },
        ],
      },
      { code: 1 },
    );
    expect(compactionVerdict(result, { noop: "too small" })).toEqual({
      kind: "noop",
    });
  });

  const quiet = reply({ text: "" });

  it("takes silence as a claim only where the harness is known to be silent", () => {
    expect(compactionVerdict(quiet, { silent: true })).toEqual({
      kind: "silent",
    });
    expect(compactionVerdict(quiet)).toMatchObject({ kind: "failed" });
  });

  it("keeps secrets out of the reason", () => {
    const token = "k".repeat(40);
    const failed = compactionVerdict({
      ...quiet,
      code: 1,
      stderr: `request failed: Authorization: Bearer ${token}`,
    });
    expect(JSON.stringify(failed)).toContain("request failed");
    expect(JSON.stringify(failed)).not.toContain(token);
  });
});

/** One turn, a compaction, and the next turn at the context size it reports. */
async function compactThenTurn(
  stubOptions: AcpxStubOptions,
  verdict: CompactionVerdictPatterns | undefined,
  used: number,
) {
  const stub = createAcpxStub({
    usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
    ...stubOptions,
  });
  const cwd = path.dirname(stub.binary);
  try {
    const harness = new AcpxHarness({
      id: "agent-a",
      retention: "short",
      binary: stub.binary,
      sessionDir: cwd,
      acpx: { agent: "agent-a", compact: true, usage: { cache: true } },
      compactVerdict: verdict,
    });
    const first = await harness.turn(request(cwd, "first [[used:40000]]"));
    const { session } = await harness.compact(first.session!);
    const second = await harness.turn(
      request(cwd, `second [[used:${used}]]`, { session }),
    );
    const third = await harness.turn(
      request(cwd, `third [[used:${used + 5_000}]]`, {
        session: second.session,
      }),
    );
    return { first, session, second, third };
  } finally {
    stub.cleanup();
  }
}

describe("compaction proof on the next turn", () => {
  it("keeps a silent compaction once the context shrank, and never judges it twice", async () => {
    const { first, session, second, third } = await compactThenTurn(
      { compact: "bare" },
      { silent: true },
      9_000,
    );
    expect(first.session?.contextTokens).toBe(40_000);
    expect(session.compactedFrom).toBe(40_000);
    expect(session.compacted).toBe(false);
    expect(second.session).toMatchObject({
      compacted: true,
      contextTokens: 9_000,
    });
    expect(second.session?.compactedFrom).toBeUndefined();
    expect(third.session?.compacted).toBe(true);
  });

  it("takes back a compaction whose context did not shrink, whatever the harness said", async () => {
    const { session, second } = await compactThenTurn(
      { compact: "ok" },
      undefined,
      40_000,
    );
    expect(session.compacted).toBe(true);
    expect(second.session?.compacted).toBe(false);
    expect(second.session?.compactedFrom).toBeUndefined();
  });

  it("lets a size first seen after a tool call prove a compaction but not disprove it", async () => {
    const lateReading = async (used: number) => {
      const stub = createAcpxStub({
        compact: "bare",
        usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
      });
      const cwd = path.dirname(stub.binary);
      try {
        const harness = new AcpxHarness({
          id: "agent-a",
          retention: "short",
          binary: stub.binary,
          sessionDir: cwd,
          acpx: { agent: "agent-a", compact: true },
          compactVerdict: { silent: true },
        });
        const first = await harness.turn(request(cwd, "first [[used:40000]]"));
        const { session } = await harness.compact(first.session!);
        const next = await harness.turn(
          request(cwd, `next [[tool]] [[used:${used}]]`, { session }),
        );
        return next.session;
      } finally {
        stub.cleanup();
      }
    };
    expect(await lateReading(30_000)).toMatchObject({ compacted: true });
    const undecided = await lateReading(60_000);
    expect(undecided?.compacted).toBe(false);
    expect(undecided?.compactedFrom).toBeUndefined();
  });

  it("refuses a silent compaction nothing could ever prove", async () => {
    const stub = createAcpxStub({ compact: "bare" });
    const cwd = path.dirname(stub.binary);
    try {
      const harness = new AcpxHarness({
        id: "agent-a",
        retention: "short",
        binary: stub.binary,
        sessionDir: cwd,
        acpx: { agent: "agent-a", compact: true },
        compactVerdict: { silent: true },
      });
      const first = await harness.turn(request(cwd, "first"));
      expect(first.session?.contextTokens).toBeUndefined();
      await expect(harness.compact(first.session!)).rejects.toThrow(
        /context size/,
      );
    } finally {
      stub.cleanup();
    }
  });

  it("judges only a size reported before the turn's own tool calls grew it", () => {
    const update = (body: Record<string, unknown>) =>
      JSON.stringify({ method: "session/update", params: { update: body } });
    const parser = new AcpxTranscriptParser();
    parser.feedLine(update({ sessionUpdate: "usage_update", used: 90_000 }));
    parser.feedLine(JSON.stringify({ id: 1, method: "session/prompt" }));
    parser.feedLine(
      update({ sessionUpdate: "tool_call", toolCallId: "t", title: "read" }),
    );
    parser.feedLine(update({ sessionUpdate: "usage_update", used: 70_000 }));
    expect(parser.result().contextTokens).toEqual({ last: 70_000 });
  });

  it("ignores a success message replayed before the prompt", () => {
    const chunk = (text: string) =>
      JSON.stringify({
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
    const parser = new AcpxTranscriptParser();
    parser.feedLine(chunk("All folded."));
    parser.feedLine(JSON.stringify({ id: 1, method: "session/prompt" }));
    parser.feedLine(
      JSON.stringify({ id: 1, result: { stopReason: "end_turn" } }),
    );
    expect(parser.result().text).toBe("");
  });

  it("judges a claim on the first turn after it only, and drops it with the session", async () => {
    const stub = createAcpxStub({
      compact: "bare",
      usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
      modelBehaviors: { "host/quiet": { usage: null } },
    });
    const cwd = path.dirname(stub.binary);
    try {
      const harness = new AcpxHarness({
        id: "agent-a",
        retention: "short",
        binary: stub.binary,
        sessionDir: cwd,
        acpx: { agent: "agent-a", compact: true },
        compactVerdict: { silent: true },
      });
      const first = await harness.turn(request(cwd, "first [[used:40000]]"));
      const { session } = await harness.compact(first.session!);
      const quiet = await harness.turn(
        request(cwd, "quiet", { session, model: { id: "host/quiet" } }),
      );
      expect(quiet.session?.compactedFrom).toBeUndefined();
      const judged = await harness.turn(
        request(cwd, "loud [[used:41000]]", { session: quiet.session }),
      );
      expect(judged.session?.compacted).toBe(false);

      stub.closeSession(session.id);
      const fresh = await harness.turn(request(cwd, "again", { session }));
      expect(fresh.session?.id).not.toBe(session.id);
      expect(fresh.session?.compacted).toBe(false);
    } finally {
      stub.cleanup();
    }
  });
});
