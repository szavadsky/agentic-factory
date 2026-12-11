import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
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
});
