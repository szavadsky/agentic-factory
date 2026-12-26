import { describe, expect, it } from "bun:test";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { waitForBatch } from "../../src/kernel/dispatch.js";
import type { SteerWatch } from "../../src/kernel/dispatch-types.js";
import {
  STEER_DEBOUNCE_MS,
  STEER_WATCH_TICK_MS,
} from "../../src/kernel/dispatch-watch.js";
import { defaultSleep } from "../../src/kernel/sleep.js";
import { TIMEOUT_SETTLE_GRACE_MS } from "../../src/kernel/flow.js";
import { trackHarnessTimeouts } from "../../src/kernel/flow-timeouts.js";
import { DEFAULT_PUSH_TIMEOUT_SEC } from "../../src/kernel/store-git-writer.js";
import { createSteerWatch } from "../../src/kernel/dispatch-watch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import type { Harness } from "../../src/harness/types.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";

function realSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * The production timer windows the timer-bound integration tests shrink or
 * inject around. Shrinking a test's window is only safe while these hold.
 */
describe("production timer windows", () => {
  it("keeps the debounce, tick, grace and push windows the tests rely on", () => {
    expect(STEER_DEBOUNCE_MS).toBe(60_000);
    expect(STEER_WATCH_TICK_MS).toBe(5_000);
    // Windows adds the bound its adapter spends asking a harness to cancel.
    expect(TIMEOUT_SETTLE_GRACE_MS).toBe(
      hostOs().platform === "windows" ? 10_000 : 5_000,
    );
    expect(DEFAULT_PUSH_TIMEOUT_SEC).toBe(30);
  });

  it("waits the production grace when the orphan outlives it", async () => {
    const sleepCalls: number[] = [];
    let resolveTurn!: () => void;
    const hanging: Harness = {
      id: "hanging",
      caps: async () => ({}) as never,
      turn: async () => {
        await new Promise<void>((resolve) => {
          resolveTurn = resolve;
        });
        return {} as never;
      },
    };
    const tracker = trackHarnessTimeouts([hanging], {
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
      },
    });
    const turn = tracker.harnesses[0]!.turn({
      timeouts: { abortMs: 1 },
    } as never);
    // The grace sleep resolves immediately, so the orphan is abandoned.
    await tracker.waitSettled();
    expect(sleepCalls).toEqual([TIMEOUT_SETTLE_GRACE_MS]);
    resolveTurn();
    await turn.catch(() => undefined);
  });

  it("waits the configured grace instead of the production one", async () => {
    const sleepCalls: number[] = [];
    let resolveTurn!: () => void;
    const hanging: Harness = {
      id: "hanging",
      caps: async () => ({}) as never,
      turn: async () => {
        await new Promise<void>((resolve) => {
          resolveTurn = resolve;
        });
        return {} as never;
      },
    };
    const tracker = trackHarnessTimeouts([hanging], {
      graceMs: 50,
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
      },
    });
    const turn = tracker.harnesses[0]!.turn({
      timeouts: { abortMs: 1 },
    } as never);
    await tracker.waitSettled();
    expect(sleepCalls).toEqual([50]);
    resolveTurn();
    await turn.catch(() => undefined);
  });

  it("announces a debounce batch on the injected clock, not the real one", async () => {
    const { repo, goal } = setupFlowRepo({});
    const runtime = await makeRuntime(repo, goal, {});
    writePlan(runtime);
    let fakeNow = Date.now();
    const watch = createSteerWatch(runtime.store, new Set(), {
      tickMs: 5,
      debounceMs: 1_000,
      now: () => fakeNow,
    });
    try {
      await postSteer(runtime.store, "s-alpha", "Keep alpha unmerged.");
      // Real time passes (the watch ticks) but the fake clock stands still,
      // so nothing is due.
      const early = await Promise.race([
        watch.wake().then(() => "announced"),
        realSleep(100).then(() => "timeout"),
      ]);
      expect(early).toBe("timeout");
      // Advancing the fake clock past the window makes the batch due on the
      // next tick, without any real wait.
      fakeNow += 5_000;
      // 200ms is far under the ~900ms a real-clock watch would still wait,
      // so a watch ignoring the injected clock yields "timeout" here.
      const late = await Promise.race([
        watch.wake().then(() => "announced"),
        realSleep(200).then(() => "timeout"),
      ]);
      expect(late).toBe("announced");
    } finally {
      watch.stop();
      cleanupFlowRepo(repo);
    }
  });

  it("releases the default sleep's timer and settles quickly when aborted", async () => {
    const loser = new AbortController();
    const start = Date.now();
    const slept = defaultSleep(5_000, { signal: loser.signal });
    await realSleep(10);
    loser.abort();
    await slept;
    expect(Date.now() - start).toBeLessThan(1_000);

    // An unreleased 5s timer keeps a standalone process alive past 1s.
    const pkgRoot = path.resolve(import.meta.dir, "../..");
    const procStart = Date.now();
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        [
          'import { defaultSleep } from "./src/kernel/sleep.js";',
          "const ac = new AbortController();",
          "const pending = defaultSleep(5_000, { signal: ac.signal });",
          "setTimeout(() => ac.abort(), 10);",
          "await pending;",
        ].join("\n"),
      ],
      { cwd: pkgRoot, timeout: 1_500 },
    );
    expect(result.exitCode).toBe(0);
    expect(Date.now() - procStart).toBeLessThan(1_000);
  });

  it("resolves immediately on a pre-aborted signal and rejects non-AbortError", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const start = Date.now();
    await defaultSleep(5_000, { signal: preAborted.signal });
    expect(Date.now() - start).toBeLessThan(1_000);

    await expect(
      defaultSleep(100, { signal: {} as AbortSignal }),
    ).rejects.toThrow(TypeError);
  });

  it("aborts the grace sleep when the orphan settles first", async () => {
    let seen: AbortSignal | undefined;
    let resolveTurn!: (result: never) => void;
    const quick: Harness = {
      id: "quick",
      caps: async () => ({}) as never,
      turn: () =>
        new Promise<never>((resolve) => {
          resolveTurn = resolve;
        }),
    };
    const tracker = trackHarnessTimeouts([quick], {
      graceMs: 5_000,
      sleep: async (_ms: number, opts?: { signal?: AbortSignal }) => {
        seen = opts?.signal;
        await new Promise<void>(() => {});
      },
    });
    tracker.harnesses[0]!.turn({ timeouts: { abortMs: 1 } } as never);
    const settled = tracker.waitSettled();
    resolveTurn({} as never);
    await settled;
    expect(seen?.aborted).toBe(true);
  });

  it("aborts the batch sleep when the watch wakes first", async () => {
    let seen: AbortSignal | undefined;
    const watch = { wake: async () => {} } as SteerWatch;
    await waitForBatch(5_000, watch, async (_ms, opts) => {
      seen = opts?.signal;
      await new Promise<void>(() => {});
    });
    expect(seen?.aborted).toBe(true);
  });
});
