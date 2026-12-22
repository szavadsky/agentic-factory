import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import {
  ABORT_FIRES_MS,
  ABORT_MS,
  concurrentSilentTurns,
  probeHarness,
  steerMessages,
  TOOL_DONE_MS,
  withProbeEnv,
} from "./omp-silence-probe-helpers.js";

describe("OmpHarness silence probe", () => {
  // Abort tiers and TOOL_DONE_MS carry SPAWN_ALLOWANCE_MS so the abort timer
  // outlasts the fake's spawn under gate load, even when CPU saturation
  // inflates each RPC round-trip several-fold. ABORT_MS stays below
  // TOOL_DONE_MS so the tool completes after the abort wall, proving the
  // declared wait extended it. The three-fire cases use ABORT_FIRES_MS so
  // three 450ms no-progress rounds plus the probe's version spawn and RPC
  // round-trips settle before the abort backstop. The response tier stays
  // disabled (responseMs 0) in every adapter case below: the reply window is
  // the same 450ms, carried by noProgressMs as the policy fallback, while
  // time-to-first-frame is fake startup latency — a loaded fake emitting its
  // first frame past a response tier must not read as a probe-protocol
  // defect.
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
        { FAKE_TOOL_START: "1", FAKE_TOOL_END_MS: "1200", FAKE_STEER_LOG: log },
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
      expect(elapsed).toBeGreaterThanOrEqual(1200);
      expect(elapsed).toBeLessThan(15_000 + SPAWN_ALLOWANCE_MS);
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("a never-returning silent tool call ends at the no-progress tier", async () => {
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
            // The window outlasts a slow fake start, so no toolless probe precedes the tool.
            timeouts: {
              responseMs: 0,
              noProgressMs: 1_500,
              abortMs: ABORT_FIRES_MS,
            },
          });
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 1500ms exceeded (probe: probe delivered, no reply within 1500ms; open tool tool:t1#1 silent 3 fire(s))",
          });
        },
      );
      expect(elapsed).toBeGreaterThanOrEqual(5_500);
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
            timeouts: {
              responseMs: 0,
              noProgressMs: 450,
              abortMs: ABORT_FIRES_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 450ms exceeded (probe: probe reply unparsed; open tool tool:t1#1 silent 3 fire(s))",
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
            timeouts: {
              responseMs: 0,
              noProgressMs: 450,
              abortMs: ABORT_FIRES_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 450ms exceeded (probe: probe reply unparsed; open tool tool:t1#1 silent 3 fire(s))",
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

  it("an unacked steer ends a silent open tool at no-progress as unprobeable", async () => {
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
              abortMs: ABORT_FIRES_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 450ms exceeded (probe: unprobeable: steer not acknowledged; open tool tool:t1#1 silent 3 fire(s))",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 180_000);

  it("an old binary ends a silent open tool at no-progress without steering", async () => {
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
              abortMs: ABORT_FIRES_MS,
            },
          });
          expect(result.stop).toEqual({
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 450ms exceeded (probe: unprobeable: steer unsupported; open tool tool:t1#1 silent 3 fire(s))",
          });
        },
      );
      expect(steerMessages(dir)).toHaveLength(0);
    } finally {
      cleanup();
    }
  }, 180_000);
});

describe("OmpHarness silence probe reply timing", () => {
  it("a reply arriving with the steer ack still extends the turn", async () => {
    const { harness, cleanup } = probeHarness();
    try {
      await withProbeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "Silent 60",
          FAKE_STEER_REPLY_WITH_ACK: "1",
          FAKE_TOOL_DONE_MS: TOOL_DONE_MS,
        },
        async () => {
          const result = await harness.turn({
            model: { id: "local-host/lamp-mini-free" },
            cwd: os.tmpdir(),
            prompt: "wait",
            timeouts: { responseMs: 0, noProgressMs: 450, abortMs: ABORT_MS },
          });
          expect(result.stop).toEqual({ kind: "done" });
        },
      );
    } finally {
      cleanup();
    }
  }, 180_000);
});
