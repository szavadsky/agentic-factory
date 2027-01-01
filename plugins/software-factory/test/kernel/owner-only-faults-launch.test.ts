import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireRunLock } from "../../src/kernel/lock.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import { testPriceSource } from "../helpers/price-source.js";
import { GIB, MIB, statfsBytes } from "../helpers/statfs.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";

describe("owner-only faults at launch start", () => {
  it("reclaims stale factory launch scratch before refusing launch headroom", async () => {
    const goal = makeGoal();
    const paths = resolveGoalPaths(
      loadConfigs(goal.repo.dir),
      goal.repo.dir,
      "demo",
    );
    const runtimeDir = path.join(paths.worktreeRoot, ".factory-runtime");
    const scratchParent = path.join(runtimeDir, "scratch");
    const staleSame = path.join(scratchParent, "demo", "stale-launch");
    const staleFree = path.join(scratchParent, "other-free", "stale-launch");
    const liveOther = path.join(scratchParent, "other-live", "live-launch");
    for (const dir of [staleSame, staleFree, liveOther]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const held = acquireRunLock(goal.repo.dir, "goal-other-live", {
      runtimeDir,
    });
    const acpxDir = makeTmp("owner-only-acpx-");
    const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
      fs.existsSync(staleSame) || fs.existsSync(staleFree)
        ? statfsBytes(100 * MIB)
        : statfsBytes(6 * GIB)) as unknown as typeof fs.statfsSync);
    let prepared: Awaited<ReturnType<typeof prepareLaunch>> | undefined;
    try {
      expect(held).not.toBeNull();
      prepared = await prepareLaunch({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        acpxSessionsDir: acpxDir,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(fs.existsSync(staleSame)).toBe(false);
      expect(fs.existsSync(staleFree)).toBe(false);
      expect(fs.existsSync(liveOther)).toBe(true);
    } finally {
      await prepared?.finish().catch(() => undefined);
      held?.release();
      statfsSpy.mockRestore();
      cleanup(goal);
    }
  });

  it("still refuses a disk full of non-factory files with one actionable headroom message", async () => {
    const goal = makeGoal();
    const paths = resolveGoalPaths(
      loadConfigs(goal.repo.dir),
      goal.repo.dir,
      "demo",
    );
    const runtimeDir = path.join(paths.worktreeRoot, ".factory-runtime");
    const scratchParent = path.join(runtimeDir, "scratch");
    const stale = path.join(scratchParent, "demo", "stale-launch");
    fs.mkdirSync(stale, { recursive: true });
    const foreign = fs.mkdtempSync(
      path.join(os.tmpdir(), "owner-only-foreign-"),
    );
    fs.writeFileSync(path.join(foreign, "user-data.txt"), "keep\n");
    const acpxDir = makeTmp("owner-only-acpx-");
    const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
      statfsBytes(100 * MIB)) as unknown as typeof fs.statfsSync);
    try {
      await expect(
        prepareLaunch({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnesses: { fake: doneHarness() },
          baseGates: false,
          acpxSessionsDir: acpxDir,
          priceSource: testPriceSource(goal.repo.dir),
        }),
      ).rejects.toThrow(
        `temporary directory "${os.tmpdir()}" has insufficient headroom: ${100 * MIB} bytes free, need ${2 * GIB} bytes. operator: purge ${os.tmpdir()} or lower limits.minTmpFreeBytes`,
      );
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.readFileSync(path.join(foreign, "user-data.txt"), "utf8")).toBe(
        "keep\n",
      );
    } finally {
      statfsSpy.mockRestore();
      removeTreeSync(foreign);
      cleanup(goal);
    }
  });
});
