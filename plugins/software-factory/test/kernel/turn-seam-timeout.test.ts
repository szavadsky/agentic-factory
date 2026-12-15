import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness, TurnResult } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { killPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  directRequest,
  type OwnedProcess,
  signalOwned,
  TrackedTimeoutHarness,
  waitForStartToken,
} from "../helpers/tracked-timeout.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

const agentVars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

function defined<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`timeout fixture: ${label} missing`);
  }
  return value;
}

/** A live child standing in for an owned process or a pid replacement. */
async function spawnHolder(): Promise<OwnedProcess> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60_000);",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // best-effort cleanup
    }
    throw new Error("timeout fixture: holder did not start");
  }
  child.unref();
  try {
    return { pid, start: await waitForStartToken(pid) };
  } catch (error) {
    killPids([pid]);
    throw error;
  }
}

async function setupTrackedRuntime(
  prefix: string,
  tracked: TrackedTimeoutHarness,
): Promise<{
  root: string;
  dir: string;
  runtime: ReturnType<typeof runtimeFor>;
  planPath: string;
}> {
  const root = makeTmp(prefix);
  const dir = path.join(root, "wt");
  fs.mkdirSync(dir, { recursive: true });
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  // The orphan timeline (worker identity + gated abort + reap) can exceed the
  // 5 s default settle grace under load; the worker never self-expires.
  runtime.limits.timeoutSettleGraceMs = 30_000;
  (runtime.harnesses as Map<string, Harness>).set("tracked", tracked);
  runtime.configs.run.aliases.architect = {
    harness: "tracked",
    model: "tracked-model",
  };
  await runtime.store.ensureLayout();
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n", "utf8");
  return { root, dir, runtime, planPath };
}

async function waitForReady(
  tracked: TrackedTimeoutHarness,
): Promise<{ leader: OwnedProcess; worker: OwnedProcess }> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const leader = tracked.leader;
    const worker = tracked.worker;
    if (leader !== undefined && worker !== undefined) return { leader, worker };
    if (Date.now() >= deadline) {
      throw new Error(
        "timeout fixture: leader and worker identities were not established within 15s",
      );
    }
    await Bun.sleep(10);
  }
}

describe("turn seam reap on wall timeout", () => {
  it("reaps a timed-out tracked harness's stray worker before settle", async () => {
    const tracked = new TrackedTimeoutHarness();
    const { root, dir, runtime, planPath } = await setupTrackedRuntime(
      "turn-seam-timeout-",
      tracked,
    );
    let settleWorkerAlive: boolean | undefined;
    let worker: OwnedProcess | undefined;
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
        settle: async () => {
          const identified = tracked.worker;
          if (identified === undefined) {
            throw new Error(
              "worker identity was never established before settle",
            );
          }
          worker = identified;
          // Instantaneous check: waitDead would block until the reap lands.
          settleWorkerAlive = hostOs().isProcessAlive(identified.pid);
          return {};
        },
      });
      const settledWorker = defined(worker, "settled worker identity");
      const leader = defined(tracked.leader, "leader identity");
      expect(result.record.stop?.kind).toBe("infra");
      expect(tracked.failure).toBeUndefined();
      expect(settledWorker.pid).not.toBe(leader.pid);
      expect(settleWorkerAlive).toBe(false);
      expect(await waitDead([settledWorker.pid])).toEqual([]);
    } finally {
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the worker live at settle when the applicable reap is disabled", async () => {
    const tracked = new TrackedTimeoutHarness({ reap: false });
    const { root, dir, runtime, planPath } = await setupTrackedRuntime(
      "turn-seam-timeout-noreap-",
      tracked,
    );
    let settleWorkerAlive: boolean | undefined;
    let worker: OwnedProcess | undefined;
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
        settle: async () => {
          const identified = tracked.worker;
          if (identified === undefined) {
            throw new Error(
              "worker identity was never established before settle",
            );
          }
          worker = identified;
          settleWorkerAlive =
            hostOs().isProcessAlive(identified.pid) &&
            hostOs().processStartTime(identified.pid) === identified.start;
          return {};
        },
      });
      const survivor = defined(worker, "settled worker identity");
      expect(result.record.stop?.kind).toBe("infra");
      expect(tracked.failure).toBeUndefined();
      expect(settleWorkerAlive).toBe(true);
      expect(hostOs().isProcessAlive(survivor.pid)).toBe(true);
      await tracked.cleanup();
      expect(await waitDead([survivor.pid])).toEqual([]);
    } finally {
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("spares a replacement process and removes an owned survivor", async () => {
    const owned = await spawnHolder();
    let replacement = await spawnHolder();
    while (replacement.start === owned.start) {
      killPids([replacement.pid]);
      await waitDead([replacement.pid]);
      await Bun.sleep(100);
      replacement = await spawnHolder();
    }
    try {
      expect(
        signalOwned(owned, () => {
          process.kill(owned.pid, "SIGKILL");
        }),
      ).toBe("signalled");
      expect(await waitDead([owned.pid])).toEqual([]);
      let signalledReplacement = false;
      expect(
        signalOwned({ pid: replacement.pid, start: owned.start }, () => {
          signalledReplacement = true;
          process.kill(replacement.pid, "SIGKILL");
        }),
      ).toBe("replaced");
      expect(signalledReplacement).toBe(false);
      expect(hostOs().isProcessAlive(replacement.pid)).toBe(true);
      expect(
        signalOwned(owned, () => {
          throw new Error("must not signal a retired pid");
        }),
      ).toBe("dead");
    } finally {
      killPids([replacement.pid]);
      await waitDead([replacement.pid]);
    }
  }, 20_000);

  it("refuses to signal an alive pid the host cannot vouch for", async () => {
    const holder = await spawnHolder();
    const realStart = hostOs().processStartTime.bind(hostOs());
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => (pid === holder.pid ? undefined : realStart(pid)),
    );
    try {
      expect(() =>
        signalOwned(holder, () => {
          process.kill(holder.pid, "SIGKILL");
        }),
      ).toThrow(/no start token/);
      expect(hostOs().isProcessAlive(holder.pid)).toBe(true);
    } finally {
      startTime.mockRestore();
      killPids([holder.pid]);
      await waitDead([holder.pid]);
    }
  }, 20_000);

  it("delayed abort spares a replaced leader pid and removes the owned worker", async () => {
    const tracked = new TrackedTimeoutHarness({ abortDelayMs: 100 });
    const dir = makeTmp("turn-seam-timeout-delayed-");
    const controller = new AbortController();
    let running: Promise<TurnResult> | undefined;
    let spy: ReturnType<typeof spyOn> | undefined;
    try {
      running = tracked.turn(directRequest(dir, controller.signal));
      void running.catch(() => undefined);
      const { leader, worker } = await waitForReady(tracked);
      const realStart = hostOs().processStartTime.bind(hostOs());
      spy = spyOn(hostOs(), "processStartTime").mockImplementation((pid) =>
        pid === leader.pid ? `${leader.start}:replacement` : realStart(pid),
      );
      controller.abort();
      expect(await waitDead([worker.pid])).toEqual([]);
      expect(hostOs().isProcessAlive(leader.pid)).toBe(true);
      spy.mockRestore();
      spy = undefined;
      await tracked.cleanup();
      const result = await running;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(tracked.failure).toBeUndefined();
    } finally {
      spy?.mockRestore();
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("failure cleanup proves current ownership of leader and worker", async () => {
    const tracked = new TrackedTimeoutHarness();
    const dir = makeTmp("turn-seam-timeout-cleanup-");
    let running: Promise<TurnResult> | undefined;
    let spy: ReturnType<typeof spyOn> | undefined;
    try {
      running = tracked.turn(directRequest(dir));
      void running.catch(() => undefined);
      const { leader, worker } = await waitForReady(tracked);
      const realStart = hostOs().processStartTime.bind(hostOs());
      spy = spyOn(hostOs(), "processStartTime").mockImplementation((pid) =>
        pid === leader.pid ? `${leader.start}:replacement` : realStart(pid),
      );
      await tracked.cleanup();
      expect(await waitDead([worker.pid])).toEqual([]);
      expect(hostOs().isProcessAlive(leader.pid)).toBe(true);
      spy.mockRestore();
      spy = undefined;
      await tracked.cleanup();
      expect(await waitDead([leader.pid])).toEqual([]);
      const result = await running;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(tracked.failure).toBeUndefined();
    } finally {
      spy?.mockRestore();
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("failure cleanup spares a replaced worker pid and retires the dead leader", async () => {
    const tracked = new TrackedTimeoutHarness({ reap: false });
    const dir = makeTmp("turn-seam-timeout-worker-");
    let running: Promise<TurnResult> | undefined;
    let spy: ReturnType<typeof spyOn> | undefined;
    try {
      running = tracked.turn(directRequest(dir));
      void running.catch(() => undefined);
      const { leader, worker } = await waitForReady(tracked);
      // Kill only the leader: the Windows tree stays and the setsid worker
      // escapes the POSIX leader group, so the worker survives.
      process.kill(leader.pid, "SIGKILL");
      const result = await running;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(tracked.failure).toBeUndefined();
      expect(hostOs().isProcessAlive(worker.pid)).toBe(true);
      const realStart = hostOs().processStartTime.bind(hostOs());
      spy = spyOn(hostOs(), "processStartTime").mockImplementation((pid) =>
        pid === worker.pid ? `${worker.start}:replacement` : realStart(pid),
      );
      await tracked.cleanup();
      expect(hostOs().isProcessAlive(worker.pid)).toBe(true);
      spy.mockRestore();
      spy = undefined;
      await tracked.cleanup();
      expect(await waitDead([worker.pid])).toEqual([]);
      expect(await waitDead([leader.pid])).toEqual([]);
    } finally {
      spy?.mockRestore();
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails the case when the detached worker never records a live identity", async () => {
    const tracked = new TrackedTimeoutHarness({ failWorkerStartup: true });
    const { root, dir, runtime, planPath } = await setupTrackedRuntime(
      "turn-seam-timeout-fail-",
      tracked,
    );
    try {
      await expect(
        runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 0 },
        }),
      ).rejects.toThrow(/worker startup failed/);
    } finally {
      await tracked.cleanup().catch(() => undefined);
      await reapGateProcesses(dir).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
