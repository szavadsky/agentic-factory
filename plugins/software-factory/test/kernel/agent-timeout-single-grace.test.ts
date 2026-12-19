import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { makeTmp } from "../helpers/tmp.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { seamEnv } from "../helpers/process.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type {
  Harness,
  SessionRef,
  TurnResult,
} from "../../src/harness/types.js";
import { turnWithTimeout } from "../../src/kernel/agent/turn-timeout.js";
import { trackHarnessTimeouts } from "../../src/kernel/flow-timeouts.js";

describe("one settle grace per timed-out or cancelled turn", () => {
  const hangingHarness: Harness = {
    id: "hanging",
    caps: async () => ({}) as never,
    // Ignores the abort: the orphan never settles.
    turn: () => new Promise<TurnResult>(() => {}),
  };

  it("abandons a hung orphan after one grace shared by turnWithTimeout and waitSettled", async () => {
    const root = makeTmp("timeout-single-grace-");
    const graceMs = 500;
    const wallMs = 50;
    const trackerSleeps: number[] = [];
    const tracker = trackHarnessTimeouts([hangingHarness], {
      graceMs,
      sleep: async (ms: number) => {
        trackerSleeps.push(ms);
      },
    });
    try {
      const start = Date.now();
      const result = await turnWithTimeout(
        tracker.harnesses[0]!,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: wallMs },
        },
        { graceMs },
      );
      // The flow's settle wait resumes the same grace deadline.
      await tracker.waitSettled();
      const elapsed = Date.now() - start;
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: `abort timeout ${wallMs}ms exceeded (orphan unsettled after ${graceMs}ms grace; session dropped)`,
      });
      // Wall plus one grace, never wall plus two.
      expect(elapsed).toBeLessThan(wallMs + 2 * graceMs - 300);
      // The already-waited orphan draws no second grace sleep.
      expect(trackerSleeps).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops the session of an orphan that never settles within the grace", async () => {
    const root = makeTmp("timeout-drop-session-");
    const graceMs = 80;
    const wallMs = 50;
    const session: SessionRef = {
      harness: "hanging",
      id: "sess-1",
      cwd: root,
      model: { id: "fake-architect" },
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "auto",
      compacted: false,
    };
    try {
      const result = await turnWithTimeout(
        hangingHarness,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          session,
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 50 },
        },
        { graceMs },
      );
      expect(result.orphanSettled).toBe(false);
      expect(result.session).toBeUndefined();
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details:
          "abort timeout 50ms exceeded (orphan unsettled after 80ms grace; session dropped)",
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the session when the orphan settles within the grace", async () => {
    const root = makeTmp("timeout-keep-session-");
    const graceMs = 500;
    const cooperativeHarness: Harness = {
      id: "cooperative",
      caps: async () => ({}) as never,
      turn: (req) =>
        new Promise<TurnResult>((resolve) => {
          req.signal?.addEventListener(
            "abort",
            () => resolve(fakeTurnResult(req)),
            { once: true },
          );
        }),
    };
    const session: SessionRef = {
      harness: "cooperative",
      id: "sess-1",
      cwd: root,
      model: { id: "fake-architect" },
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "auto",
      compacted: false,
    };
    try {
      const result = await turnWithTimeout(
        cooperativeHarness,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          session,
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 50 },
        },
        { graceMs },
      );
      expect(result.orphanSettled).toBe(true);
      expect(result.session).toEqual(session);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("shares the one grace on a caller-cancelled turn too", async () => {
    const root = makeTmp("timeout-cancel-grace-");
    const graceMs = 500;
    const trackerSleeps: number[] = [];
    const tracker = trackHarnessTimeouts([hangingHarness], {
      graceMs,
      sleep: async (ms: number) => {
        trackerSleeps.push(ms);
      },
    });
    const caller = new AbortController();
    try {
      const start = Date.now();
      const turn = turnWithTimeout(
        tracker.harnesses[0]!,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
          signal: caller.signal,
        },
        { graceMs },
      );
      const abort = setTimeout(() => caller.abort(), 50);
      const result = await turn;
      clearTimeout(abort);
      await tracker.waitSettled();
      const elapsed = Date.now() - start;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(elapsed).toBeLessThan(50 + 2 * graceMs - 300);
      expect(trackerSleeps).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "reaps a cooperative orphan's seam child before the turn settles",
    async () => {
      const root = makeTmp("timeout-cooperative-");
      const fake = new FakeHarness({ id: "fake" });
      let childPid = 0;
      fake.script((req) => {
        const child = spawn("sleep", ["30"], {
          cwd: req.cwd,
          detached: true,
          stdio: "ignore",
          env: seamEnv(newSeamId()),
        });
        childPid = child.pid ?? 0;
        child.unref();
        return new Promise<TurnResult>(() => {});
      });
      try {
        const result = await turnWithTimeout(
          fake,
          {
            model: { id: "fake-architect" },
            cwd: root,
            prompt: "spawn and hang",
            timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 80 },
          },
          { graceMs: 1_000 },
        );
        expect(result.stop.kind).toBe("infra");
        expect(childPid).toBeGreaterThan(0);
        // The fake ends on abort and its finally reap kills the stray before
        // the synthesized result resolves, so no grace wait was needed.
        expect(() => process.kill(childPid, 0)).toThrow();
      } finally {
        if (childPid > 0) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // Already reaped.
          }
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
