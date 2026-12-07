import { describe, expect, it } from "bun:test";
import type { OmpRpc } from "../../src/harness/omp/rpc.js";
import { OmpTurnSilence } from "../../src/harness/omp/turn/silence.js";
import type { SilenceProbeHost } from "../../src/harness/omp/turn/types.js";
import { DEFAULT_SILENCE_PROBE } from "../../src/harness/silence-probe.js";

describe("streamed probe reply", () => {
  function streamedSilence(): {
    silence: OmpTurnSilence;
    extended: number[];
  } {
    const extended: number[] = [];
    const host: SilenceProbeHost = {
      timeouts: () => ({ responseMs: 200, noProgressMs: 150, abortMs: 600 }),
      rpc: () =>
        ({ request: async () => ({ success: true }) }) as unknown as OmpRpc,
      supportsSteering: async () => true,
      settled: () => false,
      yielded: () => false,
      awaitingSettled: () => false,
      resetNoProgress: () => {},
      abort: () => {},
      extendAbort: (waitMs: number) => {
        extended.push(waitMs);
      },
      reportDeadline: () => {},
    };
    return {
      silence: new OmpTurnSilence(host, DEFAULT_SILENCE_PROBE),
      extended,
    };
  }

  function textMessage(text: string): unknown {
    return { role: "assistant", content: [{ type: "text", text }] };
  }

  it("does not commit an in-flight number from text deltas", async () => {
    const { silence, extended } = streamedSilence();
    await silence.onNoProgressTimer();
    expect(silence.note).toBe("probe delivered, awaiting reply");
    const stream: Array<[string, string]> = [
      ["Silent ", "Silent "],
      ["Silent 6", "6"],
      ["Silent 60", "0"],
    ];
    for (const [cumulative, delta] of stream) {
      silence.accumulateReply({
        type: "message_update",
        message: textMessage(cumulative),
        assistantMessageEvent: { type: "text_delta", delta },
      });
    }
    // "Silent 6" mid-stream never committed: the number was in flight.
    expect(extended).toEqual([]);
    expect(silence.note).toBe("probe delivered, awaiting reply");
    silence.accumulateReply({
      type: "message_end",
      message: textMessage("Silent 60"),
    });
    expect(extended).toEqual([3_600_000]);
    expect(silence.note).toBe("reply Silent 60min");
  });

  it("replaces cumulative snapshots instead of appending them", async () => {
    const { silence, extended } = streamedSilence();
    await silence.onNoProgressTimer();
    for (const cumulative of ["Silent ", "Silent 6", "Silent 60"]) {
      silence.accumulateReply({
        type: "message_update",
        message: textMessage(cumulative),
      });
    }
    expect(extended).toEqual([]);
    silence.accumulateReply({
      type: "message_end",
      message: textMessage("Silent 60"),
    });
    expect(extended).toEqual([3_600_000]);
    expect(silence.note).toBe("reply Silent 60min");
  });

  it("commits a terminated number mid-stream", async () => {
    const { silence, extended } = streamedSilence();
    await silence.onNoProgressTimer();
    silence.accumulateReply({
      type: "message_update",
      message: textMessage("Silent 60 min"),
      assistantMessageEvent: {
        type: "text_delta",
        delta: "Silent 60 min",
      },
    });
    expect(extended).toEqual([3_600_000]);
    expect(silence.note).toBe("reply Silent 60min");
  });
});
