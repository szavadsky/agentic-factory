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
import { makeTmp } from "../helpers/tmp.js";

/**
 * A fake omp RPC that opens a silent tool on prompt. Env tunes the shape:
 * FAKE_VERSION (default `omp 19.4.5`), FAKE_TOOL_START=1, FAKE_STEER_NACK=1,
 * FAKE_STEER_REPLY (+FAKE_STEER_REPLY_DELAY_MS), FAKE_TOOL_DONE_MS completes
 * the tool and the prompt, FAKE_TOOL_END_MS emits only the tool end for t1,
 * FAKE_STEER_LOG records steer messages,
 * FAKE_STEER_CHATTER emits that many textless tool updates after a steer.
 */
const PROBE_OMP = `#!/usr/bin/env bun
if (process.argv.includes("--version")) { console.log(process.env.FAKE_VERSION || "omp 19.4.5"); process.exit(0); }
const fs = require("node:fs");
const readline = require("node:readline");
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

function probeHarness(): {
  harness: OmpHarness;
  dir: string;
  cleanup: () => void;
} {
  const dir = makeTmp("omp-silence-");
  const script = path.join(dir, "fake-omp.js");
  fs.writeFileSync(script, PROBE_OMP, { mode: 0o755 });
  // The version check runs inside the first no-progress window, whose tier
  // budgets are wall-clock: answer it from sh so a load-inflated bun cold start
  // stays out of the probe chain. The RPC face still runs the fake script.
  const binary = path.join(dir, "fake-omp");
  fs.writeFileSync(
    binary,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "\${FAKE_VERSION:-omp 19.4.5}"
    exit 0
  fi
done
exec bun "${script}" "$@"
`,
    { mode: 0o755 },
  );
  const harness = new OmpHarness({
    retention: "short",
    binary,
    sessionDir: path.join(dir, "sessions"),
    envAllowlist: [
      "FAKE_VERSION",
      "FAKE_TOOL_START",
      "FAKE_STEER_NACK",
      "FAKE_STEER_REPLY",
      "FAKE_STEER_REPLY_DELAY_MS",
      "FAKE_TOOL_DONE_MS",
      "FAKE_TOOL_END_MS",
      "FAKE_STEER_LOG",
      "FAKE_STEER_CHATTER",
      "FAKE_STEER_STREAM",
    ],
    readyTimeoutMs: 5_000,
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

describe("OmpHarness silence probe", () => {
  // Tiers are sized 3x (450/450/1800, tool done 2700) so the probe chain
  // (baseline RPC, steer ack, fake reply timers) fits inside the abort budget
  // even when CPU saturation inflates each round-trip several-fold; the
  // ordering invariants (probe settles before abort, tool completes after
  // abort) are unchanged.
  it("a declared Silent wait survives past the abort tier", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "Silent 60",
          FAKE_TOOL_DONE_MS: "2700",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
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
  }, 20_000);

  it("a streamed Silent wait survives past the abort tier", async () => {
    const { harness, dir, cleanup } = probeHarness();
    const log = path.join(dir, "steers.log");
    try {
      let elapsed = 0;
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_STREAM: "1",
          FAKE_TOOL_DONE_MS: "2700",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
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
  }, 20_000);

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
      expect(elapsed).toBeLessThan(15_000);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 30_000 },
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
      expect(elapsed).toBeLessThan(15_000);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "abort timeout 1800ms exceeded (probe: probe delivered, awaiting reply)",
          });
        },
      );
      expect(elapsed).toBeGreaterThanOrEqual(1800);
      expect(elapsed).toBeLessThan(15_000);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "abort timeout 1800ms exceeded (probe: probe reply unparsed)",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "abort timeout 1800ms exceeded (probe: probe reply unparsed)",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
          FAKE_TOOL_DONE_MS: "2700",
          FAKE_STEER_LOG: log,
        },
        async () => {
          const started = Date.now();
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1800 },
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
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1500 },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "abort timeout 1500ms exceeded (probe: unprobeable: steer not acknowledged)",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 20_000);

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
            timeouts: { responseMs: 450, noProgressMs: 450, abortMs: 1500 },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "abort timeout 1500ms exceeded (probe: unprobeable: steer unsupported)",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(0);
    } finally {
      cleanup();
    }
  }, 20_000);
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
