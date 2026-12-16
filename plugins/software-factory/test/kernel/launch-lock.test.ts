import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRunLockPath, readGoalLock } from "../../src/cli/lock.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import type { RunGoalOptions } from "../../src/kernel/launch-types.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { redPin } from "../helpers/pin-gate.js";
import { testPriceSource } from "../helpers/price-source.js";
import { waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";

/** Every path under the goal's records and sessions trees, dirs marked `/`. */
function treeState(goal: ReturnType<typeof makeGoal>): string[] {
  const sessionsDir = resolveGoalPaths(
    loadConfigs(goal.repo.dir),
    goal.repo.dir,
    "demo",
  ).sessionsDir;
  const walk = (base: string, rel: string): string[] => {
    let names: string[];
    try {
      names = fs.readdirSync(base);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return names.sort().flatMap((name) => {
      const childRel = rel ? `${rel}/${name}` : name;
      const child = path.join(base, name);
      return fs.statSync(child).isDirectory()
        ? [`${childRel}/`, ...walk(child, childRel)]
        : [childRel];
    });
  };
  return [
    ...walk(goal.recordsDir, ""),
    ...walk(sessionsDir, "").map((entry) => `sessions/${entry}`),
  ];
}

/** A done harness whose preflight probe blocks until the test releases it. */
function blockedProbeHarness(): {
  harness: ReturnType<typeof doneHarness>;
  entered: () => boolean;
  release: () => void;
} {
  let probeEntered = false;
  let releaseProbe!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const harness = doneHarness();
  harness.probe = async () => {
    probeEntered = true;
    await gate;
    return { listed: true, available: [], effort: null };
  };
  return {
    harness,
    entered: () => probeEntered,
    release: () => releaseProbe(),
  };
}

/** A launch that reaches lock and log setup; the failure under test happens before any turn. */
function launchToSetup(
  goal: ReturnType<typeof makeGoal>,
  pin: string,
  extra: Partial<RunGoalOptions> = {},
): RunGoalOptions {
  return {
    repo: goal.repo.dir,
    goal: "demo",
    iterations: 1,
    pinBuild: pin,
    pinGateOverride: "test override reason",
    harnesses: { fake: doneHarness() },
    priceSource: testPriceSource(goal.repo.dir),
    ...extra,
  };
}

interface ProcessState {
  log: typeof console.log;
  warn: typeof console.warn;
  sigint: number;
  sigterm: number;
}

/** Process-wide state a failed launch must restore: console sinks and signal listeners. */
function captureProcessState(): ProcessState {
  return {
    log: console.log,
    warn: console.warn,
    sigint: process.listenerCount("SIGINT"),
    sigterm: process.listenerCount("SIGTERM"),
  };
}

function expectLaunchClean(before: ProcessState): void {
  expect(console.log).toBe(before.log);
  expect(console.warn).toBe(before.warn);
  expect(process.listenerCount("SIGINT")).toBe(before.sigint);
  expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
}

/** The goal's lock path, its free probe, and the parent of this launch's scratch root. */
function goalLockOf(goal: ReturnType<typeof makeGoal>): {
  path: string;
  free: () => boolean;
  scratchGoalDir: string;
} {
  const { worktreeRoot } = resolveGoalPaths(
    loadConfigs(goal.repo.dir),
    goal.repo.dir,
    "demo",
  );
  const runtimeDir = path.join(worktreeRoot, ".factory-runtime");
  return {
    path: getRunLockPath(goal.repo.dir, "goal-demo", { runtimeDir }),
    free: () => readGoalLock(goal.repo.dir, "demo", worktreeRoot).free,
    scratchGoalDir: path.join(runtimeDir, "scratch", "demo"),
  };
}

describe("launch lock first", () => {
  it("refuses a second launch during preflight before any store, log or session write", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal();
    const pin = redPin(root);
    const blocked = blockedProbeHarness();
    const opts = {
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 1,
      pinBuild: pin,
      pinGateOverride: "test override reason",
      harnesses: { fake: blocked.harness },
      priceSource: testPriceSource(goal.repo.dir),
      runLogHeartbeatMs: 60_000,
    };
    const first = runGoal(opts);
    let second: ReturnType<typeof runGoal> | undefined;
    try {
      await waitForCondition(blocked.entered, "the preflight probe");
      const before = treeState(goal);
      second = runGoal(opts);
      const settled = await Promise.race([
        second.then(
          () => "resolved",
          (err: Error) => `rejected: ${err.message}`,
        ),
        Bun.sleep(2_000).then(() => "pending"),
      ]);
      expect(settled).toContain("already running");
      expect(treeState(goal)).toEqual(before);
    } finally {
      blocked.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
    expect((await first).stop).toBe("done");
  }, 120_000);

  it("releases the lock and writes the terminal log line on SIGINT during preflight", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal();
    const pin = redPin(root);
    const blocked = blockedProbeHarness();
    const signals = createDrainController(() => Promise.resolve());
    let launched: ReturnType<typeof runGoal> | undefined;
    try {
      launched = runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: pin,
        pinGateOverride: "test override reason",
        harnesses: { fake: blocked.harness },
        priceSource: testPriceSource(goal.repo.dir),
        signals,
        runLogHeartbeatMs: 60_000,
      });
      await waitForCondition(blocked.entered, "the preflight probe");
      signals.handleSignal("SIGINT");
      blocked.release();
      const result = await launched;
      expect(result.stop).toBe("interrupted");
      expect(result.interruptedBy).toBe("SIGINT");
      const logDir = path.join(goal.recordsDir, "logs");
      const files = fs.readdirSync(logDir).sort();
      expect(files).toHaveLength(1);
      const lines = fs
        .readFileSync(path.join(logDir, files[0]!), "utf8")
        .split("\n")
        .filter(Boolean);
      expect(lines.some((line) => line.includes("signal received"))).toBe(true);
      expect(lines.at(-1)).toContain("launch ended");
      // The lock came back: a fresh launch runs to done.
      const again = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: pin,
        pinGateOverride: "test override reason",
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(again.stop).toBe("done");
    } finally {
      blocked.release();
      if (launched) await launched.catch(() => undefined);
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("releases the lock and uninstalls handlers when lock acquisition throws", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal();
    const pin = redPin(root);
    const lock = goalLockOf(goal);
    const before = captureProcessState();
    const originalWarn = console.warn;
    try {
      fs.mkdirSync(path.dirname(lock.path), { recursive: true });
      fs.writeFileSync(
        lock.path,
        JSON.stringify({
          pid: 999_999_999,
          host: os.hostname(),
          start: new Date(0).toISOString(),
        }),
      );
      const failure = new Error("takeover log write failed");
      console.warn = () => {
        throw failure;
      };
      try {
        await expect(runGoal(launchToSetup(goal, pin))).rejects.toThrow(
          failure.message,
        );
      } finally {
        console.warn = originalWarn;
      }
      expectLaunchClean(before);
      expect(lock.free()).toBe(true);
    } finally {
      console.warn = originalWarn;
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("stops the tee and uninstalls handlers when the heartbeat start throws", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal();
    const pin = redPin(root);
    const lock = goalLockOf(goal);
    const before = captureProcessState();
    try {
      await expect(
        runGoal(launchToSetup(goal, pin, { runLogHeartbeatMs: 0 })),
      ).rejects.toThrow(/positive interval/);
      expectLaunchClean(before);
      expect(lock.free()).toBe(true);
      const scratch = fs.existsSync(lock.scratchGoalDir)
        ? fs.readdirSync(lock.scratchGoalDir)
        : [];
      expect(scratch).toEqual([]);
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("tears down when the terminal log write throws", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal();
    const pin = redPin(root);
    const lock = goalLockOf(goal);
    const before = captureProcessState();
    let prepared: Awaited<ReturnType<typeof prepareLaunch>> | undefined;
    try {
      prepared = await prepareLaunch(launchToSetup(goal, pin));
      fs.rmSync(path.join(goal.recordsDir, "logs"), {
        recursive: true,
        force: true,
      });
      await expect(prepared?.finish()).rejects.toThrow(/ENOENT/);
      expectLaunchClean(before);
      expect(lock.free()).toBe(true);
      const scratch = fs.existsSync(lock.scratchGoalDir)
        ? fs.readdirSync(lock.scratchGoalDir)
        : [];
      expect(scratch).toEqual([]);
    } finally {
      await prepared?.finish().catch(() => undefined);
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("awaits the in-flight base check on finish before releasing the lock", async () => {
    const root = makeTmp("factory-launch-lock-");
    const goal = makeGoal({
      repoYaml: [
        "baseBranch: main",
        "artifactRoot: .factory/artifacts",
        "setup: []",
        "gates:",
        "  - { id: slow, command: 'sleep 5' }",
        "requireGates: false",
        "",
      ].join("\n"),
    });
    const pin = redPin(root);
    const lock = goalLockOf(goal);
    let prepared: Awaited<ReturnType<typeof prepareLaunch>> | undefined;
    const hasBaseline = async (): Promise<boolean> =>
      prepared === undefined
        ? false
        : (await prepared.store.listRecords()).some(
            (record) => record.step === "baseline",
          );
    try {
      prepared = await prepareLaunch(launchToSetup(goal, pin));
      expect(lock.free()).toBe(false);
      expect(await hasBaseline()).toBe(false);
      const started = Date.now();
      await prepared.finish();
      expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
      expect(lock.free()).toBe(true);
      expect(await hasBaseline()).toBe(true);
    } finally {
      await prepared?.finish().catch(() => undefined);
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
