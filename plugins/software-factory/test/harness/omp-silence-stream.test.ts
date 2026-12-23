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

  function toolSilence(): {
    silence: OmpTurnSilence;
    resets: Array<number | undefined>;
    aborts: string[];
  } {
    const resets: Array<number | undefined> = [];
    const aborts: string[] = [];
    const host: SilenceProbeHost = {
      timeouts: () => ({ responseMs: 200, noProgressMs: 150, abortMs: 600 }),
      rpc: () =>
        ({ request: async () => ({ success: true }) }) as unknown as OmpRpc,
      supportsSteering: async () => true,
      settled: () => false,
      yielded: () => false,
      awaitingSettled: () => false,
      resetNoProgress: (waitMs?: number) => {
        resets.push(waitMs);
      },
      abort: (reason: string) => {
        aborts.push(reason);
      },
      extendAbort: () => {},
      reportDeadline: () => {},
    };
    return {
      silence: new OmpTurnSilence(host, DEFAULT_SILENCE_PROBE),
      resets,
      aborts,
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

  it("starts the probe reply clock when the open tool returns", async () => {
    const { silence, resets, aborts } = toolSilence();
    silence.noteFrame({ type: "tool_execution_start", toolCallId: "t1" });
    await silence.onNoProgressTimer();
    expect(silence.awaitingReply).toBe(true);
    expect(resets).toEqual([200]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual([]);
    expect(resets).toEqual([200, 200]);
    silence.noteFrame({ type: "tool_execution_end", toolCallId: "t1" });
    silence.accumulateReply({ type: "tool_execution_end", toolCallId: "t1" });
    expect(resets).toEqual([200, 200, 200]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toBe("probe delivered, no reply within 200ms");
  });

  it("treats tool_execution_end in the steer ack chunk as tool return, not reply traffic", async () => {
    const resets: Array<number | undefined> = [];
    const aborts: string[] = [];
    let silence!: OmpTurnSilence;
    const host: SilenceProbeHost = {
      timeouts: () => ({ responseMs: 200, noProgressMs: 150, abortMs: 600 }),
      rpc: () =>
        ({
          request: async () => {
            const ack = { type: "response", success: true };
            // Same stdout chunk: rpc.ts dispatches onFrame for every line before
            // the awaited request continuation runs.
            silence.noteFrame(ack);
            silence.noteFrame({ type: "tool_execution_end", toolCallId: "t1" });
            return ack;
          },
        }) as unknown as OmpRpc,
      supportsSteering: async () => true,
      settled: () => false,
      yielded: () => false,
      awaitingSettled: () => false,
      resetNoProgress: (waitMs?: number) => {
        resets.push(waitMs);
      },
      abort: (reason: string) => {
        aborts.push(reason);
      },
      extendAbort: () => {},
      reportDeadline: () => {},
    };
    silence = new OmpTurnSilence(host, DEFAULT_SILENCE_PROBE);
    silence.noteFrame({ type: "tool_execution_start", toolCallId: "t1" });
    await silence.onNoProgressTimer();
    expect(silence.awaitingReply).toBe(true);
    expect(resets).toEqual([200, 200]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toBe("probe delivered, no reply within 200ms");
    expect(silence.awaitingReply).toBe(false);
  });

  it("treats tool_execution_end before the steer ack in the same chunk as already closed", async () => {
    const resets: Array<number | undefined> = [];
    const aborts: string[] = [];
    let silence!: OmpTurnSilence;
    const host: SilenceProbeHost = {
      timeouts: () => ({ responseMs: 200, noProgressMs: 150, abortMs: 600 }),
      rpc: () =>
        ({
          request: async () => {
            const ack = { type: "response", success: true };
            // Same stdout chunk: rpc.ts dispatches onFrame for every line before
            // the awaited request continuation runs, but here the tool end
            // arrives before the ack frame.
            silence.noteFrame({ type: "tool_execution_end", toolCallId: "t1" });
            silence.noteFrame(ack);
            return ack;
          },
        }) as unknown as OmpRpc,
      supportsSteering: async () => true,
      settled: () => false,
      yielded: () => false,
      awaitingSettled: () => false,
      resetNoProgress: (waitMs?: number) => {
        resets.push(waitMs);
      },
      abort: (reason: string) => {
        aborts.push(reason);
      },
      extendAbort: () => {},
      reportDeadline: () => {},
    };
    silence = new OmpTurnSilence(host, DEFAULT_SILENCE_PROBE);
    silence.noteFrame({ type: "tool_execution_start", toolCallId: "t1" });
    await silence.onNoProgressTimer();
    expect(silence.awaitingReply).toBe(true);
    // The close was spliced out before the ack, so there is no replay reset.
    expect(resets).toEqual([200]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toBe("probe delivered, no reply within 200ms");
    expect(silence.awaitingReply).toBe(false);
  });

  it("ends a silently dead open tool at the delivered-probe bound", async () => {
    const { silence, aborts } = toolSilence();
    silence.noteFrame({ type: "tool_execution_start", toolCallId: "t1" });
    await silence.onNoProgressTimer();
    await silence.onNoProgressTimer();
    await silence.onNoProgressTimer();
    expect(aborts).toEqual([]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toContain("open tool tool:t1#1 silent 3 fire(s)");
  });

  it("ends a silently dead open tool when steering is unsupported", async () => {
    const resets: number[] = [];
    const aborts: string[] = [];
    const host: SilenceProbeHost = {
      timeouts: () => ({ responseMs: 200, noProgressMs: 150, abortMs: 600 }),
      rpc: () =>
        ({ request: async () => ({ success: true }) }) as unknown as OmpRpc,
      supportsSteering: async () => false,
      settled: () => false,
      yielded: () => false,
      awaitingSettled: () => false,
      resetNoProgress: (waitMs: number) => {
        resets.push(waitMs);
      },
      abort: (reason: string) => {
        aborts.push(reason);
      },
      extendAbort: () => {},
      reportDeadline: () => {},
    };
    const silence = new OmpTurnSilence(host, DEFAULT_SILENCE_PROBE);
    silence.noteFrame({ type: "tool_execution_start", toolCallId: "t1" });
    await silence.onNoProgressTimer();
    await silence.onNoProgressTimer();
    expect(aborts).toEqual([]);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toContain("unprobeable: steer unsupported");
    expect(silence.note).toContain("open tool tool:t1#1 silent 3 fire(s)");
  });

  it("a post-yield reply cannot extend the wait", async () => {
    const { silence, extended } = streamedSilence();
    await silence.onNoProgressTimer();
    expect(silence.note).toBe("probe delivered, awaiting reply");
    // The yield drops the pending reply wait; a Silent text arriving
    // afterwards is not consumed as the probe reply and cannot extend.
    silence.clearReplyWait();
    expect(silence.awaitingReply).toBe(false);
    silence.accumulateReply({
      type: "message_end",
      message: textMessage("Silent 60"),
    });
    expect(extended).toEqual([]);
    expect(silence.note).toBe("probe delivered, awaiting reply");
  });

  it("no reply with no tool open aborts at the reply deadline", async () => {
    const { silence, aborts } = toolSilence();
    await silence.onNoProgressTimer();
    expect(silence.awaitingReply).toBe(true);
    await silence.onNoProgressTimer();
    expect(aborts).toEqual(["no-progress"]);
    expect(silence.note).toBe("probe delivered, no reply within 200ms");
    expect(silence.awaitingReply).toBe(false);
  });
});
