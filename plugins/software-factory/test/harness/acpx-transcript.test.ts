import { describe, expect, it } from "bun:test";
import { usageFromAcpxResult } from "../../src/harness/acpx/result-usage.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import {
  turnUsageFromTotals,
  usageFromAcpxSessionText,
} from "../../src/harness/acpx/usage.js";

function feed(lines: unknown[]): ReturnType<AcpxTranscriptParser["result"]> {
  const parser = new AcpxTranscriptParser();
  for (const line of lines) parser.feedLine(JSON.stringify(line));
  return parser.result();
}

describe("acpx transcript", () => {
  acpxTranscriptPart1();
  acpxTranscriptPart2();
  acpxTranscriptPart3();
  acpxTranscriptPart4();
  acpxTranscriptPart5();
  acpxTranscriptPart6();
  acpxTranscriptPart7();
  acpxTranscriptPart8();
  acpxTranscriptPart9();
  acpxTranscriptPart10();
});

function acpxTranscriptPart1() {
  it("keeps the last agent message when a banner is an earlier message", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "agent-a v1.5.2" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: { sessionUpdate: "available_commands_update" },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PONG" },
          },
        },
      },
      { jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } },
    ]);
    expect(summary.text).toBe("PONG");
    expect(summary.stopReason).toBe("end_turn");
    expect(summary.sessionId).toBe("s");
  });
}

function acpxTranscriptPart2() {
  it("joins streamed chunks that share a message id", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m",
            content: { type: "text", text: "P" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m",
            content: { type: "text", text: "ONG" },
          },
        },
      },
      { jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } },
    ]);
    expect(summary.text).toBe("PONG");
  });
}

function acpxTranscriptPart3() {
  it("maps agent-b prompt usage with reasoning kept disjoint from text output", () => {
    expect(
      usageFromAcpxResult({
        totalTokens: 100,
        inputTokens: 80,
        cachedReadTokens: 12,
        outputTokens: 8,
        thoughtTokens: 5,
      }),
    ).toEqual({
      in: 80,
      cacheRead: 12,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 3,
      reasoningOut: 5,
    });
  });

  it("keeps agent-c's separate output and reasoning counters", () => {
    // agent-c's total adds reasoning on top of output and cache; agent-b's
    // total already contains it, so the same numbers must not be subtracted.
    expect(
      usageFromAcpxResult({
        totalTokens: 105,
        inputTokens: 80,
        cachedReadTokens: 12,
        outputTokens: 8,
        thoughtTokens: 5,
      }),
    ).toEqual({
      in: 80,
      cacheRead: 12,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 8,
      reasoningOut: 5,
    });
  });
}

function acpxTranscriptPart4() {
  it("leaves usage unknown when the prompt result carries none", () => {
    expect(usageFromAcpxResult(undefined)).toEqual({
      in: 0,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 0,
      reasoningOut: 0,
    });
  });
}

function acpxTranscriptPart5() {
  it("records the newest usage_update cost alongside the prompt usage", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: 7163,
            size: 1048576,
            cost: { amount: 0.001, currency: "USD" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: 7200,
            size: 1048576,
            cost: { amount: 0.0032, currency: "USD" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        result: { stopReason: "end_turn", usage: { inputTokens: 10 } },
      },
    ]);
    expect(summary.usage.costUsd).toBe(0.0032);
    expect(summary.usage.in).toBe(10);
  });
}

function acpxTranscriptPart6() {
  it("leaves cost unknown for a non-USD usage_update cost", () => {
    const summary = feed([
      { jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: 7163,
            size: 1048576,
            cost: { amount: 5, currency: "EUR" },
          },
        },
      },
      { jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } },
    ]);
    expect(summary.usage.costUsd).toBeUndefined();
  });

  it("parses agent-a's /session token report", () => {
    // The exact shape from the probe: human text, cumulative session counters.
    const report =
      "Session: 01a1d37f-1c1e-…\n" +
      "Session file: /home/slava/.agent-a/agent/sessions/--tmp-acpx-agent-a-1--/s.jsonl\n" +
      "Messages: 7\n" +
      "Cost: 0\n" +
      "Tokens: in 2403, out 87, cache read 1216, cache write 0, total 3706";
    expect(usageFromAcpxSessionText(report)).toEqual({
      in: 2403,
      cacheRead: 1216,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 87,
      reasoningOut: 0,
    });
  });

  it("leaves usage unknown when /session has no token line", () => {
    expect(
      usageFromAcpxSessionText("Session: s\nMessages: 7\nCost: 0"),
    ).toBeUndefined();
  });
}

function acpxTranscriptPart7() {
  it("turns cumulative totals into a non-negative per-turn delta", () => {
    const before = {
      in: 2403,
      cacheRead: 1216,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 87,
      reasoningOut: 0,
    };
    const after = {
      in: 3000,
      cacheRead: 1500,
      cacheWrite5m: 10,
      cacheWrite1h: 0,
      out: 100,
      reasoningOut: 0,
    };
    expect(turnUsageFromTotals(after, before)).toEqual({
      in: 597,
      cacheRead: 284,
      cacheWrite5m: 10,
      cacheWrite1h: 0,
      out: 13,
      reasoningOut: 0,
    });
    expect(turnUsageFromTotals(after, undefined)).toEqual(after);
    // A reset counter must not produce a negative turn.
    expect(turnUsageFromTotals({ ...after, in: 10 }, before).in).toBe(0);
  });
}

function acpxTranscriptPart8() {
  it("reads the status from any adapter's error-info object", () => {
    const nested = feed([
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "session_info_update",
            _meta: {
              fakeagent: {
                error: {
                  message: "stream dropped",
                  fakeagentErrorInfo: {
                    responseStreamDisconnected: { httpStatusCode: 429 },
                  },
                },
              },
            },
          },
        },
      },
    ]);
    expect(nested.adapterError?.code).toBe(429);
    expect(nested.adapterError?.message).toBe("stream dropped");

    // A direct status wins over the error-info probe, which wins over `code`.
    const direct = feed([
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "session_info_update",
            _meta: {
              error: {
                httpStatusCode: 503,
                code: 500,
                fakeagentErrorInfo: { httpStatusCode: 429 },
              },
            },
          },
        },
      },
    ]);
    expect(direct.adapterError?.code).toBe(503);
  });
}

function acpxTranscriptPart9() {
  it("tracks open tool calls until their terminal update", () => {
    const parser = new AcpxTranscriptParser();
    const update = (payload: Record<string, unknown>) =>
      parser.feedLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s", update: payload },
        }),
      );

    update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "slow tool",
      status: "in_progress",
    });
    expect(parser.openToolCallName()).toBeDefined();
    expect(parser.openToolCallName()).toBe("slow tool (t1)");

    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "in_progress",
    });
    expect(parser.openToolCallName()).toBeDefined();

    update({ sessionUpdate: "tool_call", toolCallId: "t2" });
    expect(parser.openToolCallName()).toBeDefined();

    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    });
    expect(parser.openToolCallName()).toBeDefined();

    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      status: "failed",
    });
    expect(parser.openToolCallName()).toBeUndefined();

    update({ sessionUpdate: "tool_call_update", toolCallId: "unknown" });
    expect(parser.openToolCallName()).toBeUndefined();
  });

  it("forgets a tool call the replayed history left open", () => {
    const parser = new AcpxTranscriptParser();
    parser.feedLine(
      JSON.stringify({
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "old" } },
      }),
    );
    expect(parser.openToolCallName()).toBe("old");
    parser.feedLine(JSON.stringify({ id: 1, method: "session/prompt" }));
    expect(parser.openToolCallName()).toBeUndefined();
  });
}

function acpxTranscriptPart10() {
  it("does not settle on a permission answer that reuses the prompt id", () => {
    const parser = new AcpxTranscriptParser();
    const send = (frame: unknown) => parser.feedLine(JSON.stringify(frame));
    send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: {} });
    // Agent-to-client permission asks run their own id sequence (0,1,2,3...)
    // in the same stream; the answer reusing the prompt id (3) is not the
    // prompt result and must not settle the turn.
    for (const id of [0, 1, 2, 3]) {
      send({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: { sessionId: "s", toolCall: { toolCallId: `t${id}` } },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "selected", optionId: "once" } },
      });
    }
    expect(parser.hasPromptResult()).toBe(false);

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done text" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 3,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    });
    expect(parser.hasPromptResult()).toBe(true);
    const summary = parser.result();
    expect(summary.stopReason).toBe("end_turn");
    expect(summary.text).toBe("done text");
    expect(summary.usage.in).toBe(10);
    expect(summary.usage.out).toBe(5);
  });
}

describe("acpx prompt delivery", () => {
  const update = (sessionUpdate: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate, content: { type: "text", text: "x" } },
      },
    });
  const prompt = JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "session/prompt",
    params: {},
  });
  const result = (stopReason: string) =>
    JSON.stringify({ jsonrpc: "2.0", id: 7, result: { stopReason } });
  const deliveries = (lines: string[]): number => {
    let count = 0;
    const parser = new AcpxTranscriptParser(undefined, undefined, () => {
      count += 1;
    });
    for (const line of lines) parser.feedLine(line);
    return count;
  };

  it("ignores replayed history and a prompt cancelled unanswered", () => {
    expect(
      deliveries([
        update("agent_message_chunk"),
        prompt,
        update("available_commands_update"),
        result("cancelled"),
      ]),
    ).toBe(0);
  });

  it("reports delivery on the model's first output after the prompt", () => {
    expect(deliveries([prompt, update("agent_thought_chunk")])).toBe(1);
    expect(deliveries([prompt, result("end_turn")])).toBe(1);
  });
});
