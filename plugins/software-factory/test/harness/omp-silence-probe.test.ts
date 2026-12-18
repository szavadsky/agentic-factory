import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import {
  onNoProgress,
  parseSilentMinutes,
  silentWaitMs,
} from "../../src/harness/silence-probe.js";
import type { HarnessProbe } from "../../src/harness/silence-probe-types.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

/**
 * A fake omp RPC that opens a silent tool on prompt. Env tunes the shape:
 * FAKE_VERSION (default `omp 19.4.5`), FAKE_TOOL_START=1, FAKE_STEER_NACK=1,
 * FAKE_STEER_REPLY (+FAKE_STEER_REPLY_DELAY_MS), FAKE_TOOL_DONE_MS completes
 * the tool and the prompt, FAKE_TOOL_END_MS emits only the tool end for t1,
 * FAKE_STEER_LOG records steer messages,
 * FAKE_STEER_CHATTER emits that many textless tool updates after a steer.
 */
const PROBE_OMP = `import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log(process.env.FAKE_VERSION || "omp 19.4.5"); process.exit(0); }
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let promptId = null;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "prompt") {
    promptId = msg.id;
    if (process.env.FAKE_TOOL_START === "1") {
      emit({ type: "tool_execution_start", toolCallId: "t1", tool: "bash" });
    }
    const endMs = Number(process.env.FAKE_TOOL_END_MS || "0");
    if (endMs > 0) {
      setTimeout(() => {
        emit({ type: "tool_execution_end", toolCallId: "t1", status: "completed" });
      }, endMs);
    }
    const doneMs = Number(process.env.FAKE_TOOL_DONE_MS || "0");
    if (doneMs > 0) {
      setTimeout(() => {
        if (process.env.FAKE_TOOL_START === "1") {
          emit({ type: "tool_execution_end", toolCallId: "t1", status: "completed" });
        }
        emit({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
      }, doneMs);
    }
    return;
  }
  if (msg.type === "abort") {
    if (promptId) emit({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
    return;
  }
  if (msg.type === "steer") {
    if (process.env.FAKE_STEER_LOG) fs.appendFileSync(process.env.FAKE_STEER_LOG, (msg.message || "") + "\\n");
    if (process.env.FAKE_STEER_NACK === "1") {
      emit({ id: msg.id, type: "response", command: "steer", success: false, error: "steer failed" });
      return;
    }
    emit({ id: msg.id, type: "response", command: "steer", success: true, data: {} });
    const delay = Number(process.env.FAKE_STEER_REPLY_DELAY_MS || "50");
    const reply = process.env.FAKE_STEER_REPLY;
    if (reply) {
      setTimeout(() => {
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } });
      }, delay);
    }
    if (process.env.FAKE_STEER_STREAM === "1") {
      const texts = ["Silent ", "Silent 6", "Silent 60"];
      const deltas = ["Silent ", "6", "0"];
      for (let i = 0; i < 3; i += 1) {
        setTimeout(() => {
          emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: texts[i] }] }, assistantMessageEvent: { type: "text_delta", delta: deltas[i] } });
        }, delay + i * 10);
      }
      setTimeout(() => {
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Silent 60" }] } });
      }, delay + 2 * 10 + 10);
    }
    const chatter = Number(process.env.FAKE_STEER_CHATTER || "0");
    for (let i = 0; i < chatter; i += 1) {
      setTimeout((n) => {
        emit({ type: "tool_execution_update", toolCallId: "t1", sequence: n });
      }, delay + (i + 1) * 10, i);
    }
    return;
  }
  const data = msg.type === "get_last_assistant_text"
    ? { text: "tool result ok" }
    : { tokens: { input: 0, output: 0 }, cost: 0 };
  emit({ id: msg.id, type: "response", command: msg.type, success: true, data });
});
`;

/** Abort tiers plus the spawn allowance (helpers/host-latency.ts): the abort timer runs from turn start, so it must outlast the fake's spawn. */
const ABORT_MS = 1_800 + SPAWN_ALLOWANCE_MS;
const ABORT_SHORT_MS = 1_500 + SPAWN_ALLOWANCE_MS;
const TOOL_DONE_MS = String(2_700 + SPAWN_ALLOWANCE_MS);

function probeHarness(): {
  harness: OmpHarness;
  dir: string;
  cleanup: () => void;
} {
  const dir = makeTmp("omp-silence-");
  const binary = writeStubExecutable(dir, "fake-omp", PROBE_OMP);
  const harness = new OmpHarness({
    retention: "short",
    binary,
    sessionDir: path.join(dir, "sessions"),
    readyTimeoutMs: 60_000,
  });
  return {
    harness,
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Runs `fn` with `vars` overlaid on the process env, restored after. */
async function withProbeEnv(
  vars: Record<string, string>,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The steer messages one turn sent, oldest first; empty when none arrived. */
function steerMessages(dir: string): string[] {
  const file = path.join(dir, "steers.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

/**
 * Four concurrent Silent turns under parallel load, resolving with each
 * turn's reported deadline notes. Every turn must complete done inside;
 * a dropped reply breaks the extension and flips its turn to the abort
 * tier instead.
 */
async function concurrentSilentTurns(): Promise<string[][]> {
  const runs = Array.from({ length: 4 }, () => probeHarness());
  try {
    const notes: string[][] = runs.map(() => []);
    await withProbeEnv(
      {
        FAKE_TOOL_START: "1",
        FAKE_STEER_REPLY: "Silent 60",
        FAKE_TOOL_DONE_MS: TOOL_DONE_MS,
      },
      async () => {
        const results = await Promise.all(
          runs.map(({ harness }, i) =>
            harness.turn({
              model: { id: "local-host/lamp-mini-free" },
              cwd: os.tmpdir(),
              prompt: "wait",
              timeouts: {
                responseMs: 0,
                noProgressMs: 450,
                abortMs: ABORT_MS,
              },
              onDeadline: (event) => {
                if (event.note) notes[i]?.push(event.note);
              },
            }),
          ),
        );
        for (const result of results) {
          expect(result.stop).toEqual({ kind: "done" });
        }
      },
    );
    return notes;
  } finally {
    for (const run of runs) run.cleanup();
  }
}

describe("OmpHarness silence probe", () => {
  // Tiers are sized 3x (450/450/1800, tool done 2700) so the probe chain
  // (baseline RPC, steer ack, fake reply timers) fits inside the abort budget
  // even when CPU saturation inflates each round-trip several-fold; the
  // abort tiers and tool-done delay additionally carry SPAWN_ALLOWANCE_MS
  // because the abort timer runs from turn start and must outlast the
  // fake's spawn under gate load. The ordering invariants (probe settles
  // before abort, tool completes after abort) are unchanged. The response
  // tier stays disabled (responseMs 0) in every adapter case below: the
  // reply window is the same 450ms, carried by noProgressMs as the policy
  // fallback, while time-to-first-frame is fake startup latency — a loaded
  // fake emitting its first frame past a response tier must not read as a
  // probe-protocol defect.
  it("a declared Silent wait survives past the abort tier", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "Silent 60",
          FAKE_TOOL_DONE_MS: TOOL_DONE_MS,
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({ kind: "done" });
          expect(result.attempts).toHaveLength(1);
        },
      );
      // The tool completes after the abort tier: the declared wait extended it.
      expect(elapsed).toBeGreaterThan(1800);
      const steers = steerMessages(dir);
      expect(steers).toHaveLength(1);
      expect(steers[0]).toContain("Silent N min");
    } finally {
      cleanup();
    }
  }, 180_000);

  it("a streamed Silent wait survives past the abort tier", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_STREAM: "1",
          FAKE_TOOL_DONE_MS: TOOL_DONE_MS,
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({ kind: "done" });
          expect(result.attempts).toHaveLength(1);
        },
      );
      // The tool completes after the abort tier: the declared wait extended it.
      expect(elapsed).toBeGreaterThan(1800);
      const steers = steerMessages(dir);
      expect(steers).toHaveLength(1);
      expect(steers[0]).toContain("Silent N min");
    } finally {
      cleanup();
    }
  }, 180_000);

  it("concurrent Silent turns all extend under parallel load", async () => {
    // Parallel load on purpose: four adapter turns race their probe chains
    // against one another, and scheduling stretches every round-trip. With
    // the tool open a stretched reply still lands inside the abort budget,
    // so every turn must extend and complete; a dropped reply breaks the
    // extension and flips its turn to the abort tier. That outcome — done
    // with the extension reported, per turn — separates a late reply from
    // scheduling noise, which elapsed-time assertions cannot.
    const notes = await concurrentSilentTurns();
    for (const turnNotes of notes) {
      expect(turnNotes).toContain("reply Silent 60min");
    }
  }, 180_000);

  it("a missing probe reply with no tool open aborts at no-progress plus response", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv({ FAKE_STEER_LOG: log }, async () => {
        const started = Date.now();
        const result = await harness.turn({
          model: { id: "local-host/lamp-mini-free" },
          cwd: os.tmpdir(),
          prompt: "wait",
          timeouts: { responseMs: 0, noProgressMs: 450, abortMs: 30_000 },
        });
        elapsed = Date.now() - started;
        expect(result.stop).toEqual({
          kind: "infra",
          cause: "timeout",
          details:
            "no-progress timeout 450ms exceeded (probe: probe delivered, no reply within 450ms)",
        });
      });
      expect(elapsed).toBeGreaterThanOrEqual(899);
      expect(elapsed).toBeLessThan(15_000 + SPAWN_ALLOWANCE_MS);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("a probe during an open tool call does not abort before the tool returns plus response", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        { FAKE_TOOL_START: "1", FAKE_TOOL_END_MS: "2700", FAKE_STEER_LOG: log },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: 30_000 },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 450ms exceeded (probe: probe delivered, no reply within 450ms)",
          });
        },
      );
      expect(elapsed).toBeGreaterThanOrEqual(3100);
      expect(elapsed).toBeLessThan(15_000 + SPAWN_ALLOWANCE_MS);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("a never-returning tool call ends at the abort tier", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        { FAKE_TOOL_START: "1", FAKE_STEER_LOG: log },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details: `abort timeout ${ABORT_MS}ms exceeded (probe: probe delivered, awaiting reply)`,
          });
        },
      );
      expect(elapsed).toBeGreaterThanOrEqual(1800);
      expect(elapsed).toBeLessThan(15_000 + SPAWN_ALLOWANCE_MS);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("an unparsed reply waits on without a second probe", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "still working on it",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details: `abort timeout ${ABORT_MS}ms exceeded (probe: probe reply unparsed)`,
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("reply-wait traffic without text waits on instead of aborting", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_CHATTER: "3",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details: `abort timeout ${ABORT_MS}ms exceeded (probe: probe reply unparsed)`,
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("honors the kernel-supplied probe text and parse", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    const probeText = "CUSTOM-PROBE: reply Waiting N";
    try {
      let elapsed = 0;
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "Waiting 5",
          FAKE_TOOL_DONE_MS: TOOL_DONE_MS,
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
            silenceProbe: {
              text: probeText,
              parseMinutes: (text) => {
                const match = /waiting\s*(\d+)/i.exec(text);
                return match ? Number(match[1]) : undefined;
              },
            },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({ kind: "done" });
        },
      );
      // The custom parse applied the declared wait past the abort tier.
      expect(elapsed).toBeGreaterThan(1800);
      expect(steerMessages(dir)).toEqual([probeText]);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("an unacked steer waits under abort as unprobeable", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_NACK: "1",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: {
              responseMs: 0,
              noProgressMs: 450,
              abortMs: ABORT_SHORT_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details: `abort timeout ${ABORT_SHORT_MS}ms exceeded (probe: unprobeable: steer not acknowledged)`,
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("an old binary waits under abort without steering", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      await withProbeEnv(
        {
          FAKE_VERSION: "omp 17.1.0",
          FAKE_TOOL_START: "1",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: {
              responseMs: 0,
              noProgressMs: 450,
              abortMs: ABORT_SHORT_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details: `abort timeout ${ABORT_SHORT_MS}ms exceeded (probe: unprobeable: steer unsupported)`,
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(0);
    } finally {
      cleanup();
    }
  }, 180_000);
});

describe("silence probe policy", () => {
  const tiers = { responseMs: 200, noProgressMs: 150, abortMs: 600 };

  it("parses Silent N leniently", () => {
    expect(parseSilentMinutes("Silent 60")).toBe(60);
    expect(parseSilentMinutes("still working, Silent 5 min")).toBe(5);
    expect(parseSilentMinutes("silent5")).toBe(5);
    expect(parseSilentMinutes("SILENT  12 minutes")).toBe(12);
    expect(parseSilentMinutes("still working on it")).toBeUndefined();
    expect(parseSilentMinutes("Silent 0")).toBeUndefined();
    expect(parseSilentMinutes("")).toBeUndefined();
  });

  it("clamps a declared wait to the timer range", () => {
    expect(silentWaitMs(60)).toBe(3_600_000);
    expect(silentWaitMs(99_999_999)).toBe(2_147_483_647);
  });

  it("waits under abort when the harness cannot answer", async () => {
    let calls = 0;
    const probe: HarnessProbe = {
      canProbeNow: () => false,
      probe: async () => {
        calls += 1;
        return "delivered";
      },
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
    expect(calls).toBe(0);
  });

  it("treats a failed probe send as unprobeable", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => {
        throw new Error("steer blew up");
      },
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
  });

  it("treats an unacked steer as unprobeable", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => "unprobeable",
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
  });

  it("waits the response tier for a delivered probe reply", async () => {
    let sent: string | undefined;
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async (text) => {
        sent = text;
        return "delivered";
      },
    };
    expect(await onNoProgress(probe, tiers, { text: "ping" })).toEqual({
      wait: 200,
    });
    expect(sent).toBe("ping");
  });

  it("falls back to the silence bound when the response tier is disabled", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => "delivered",
    };
    expect(await onNoProgress(probe, { ...tiers, responseMs: 0 })).toEqual({
      wait: 150,
    });
  });
});
