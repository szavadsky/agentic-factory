import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { getRunLockPath, isRunLockFree } from "../../src/cli/lock.js";
import { launchLedgerPathForLock } from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { writeStaleLock } from "../helpers/lock-fixture.js";
import { cleanupFlowRepo, setupFlowRepo } from "../kernel/s2-helpers.js";

async function cleanWithCapture(
  repoDir: string,
  goal: string,
): Promise<{ code: number; err: string }> {
  const errors: string[] = [];
  const errorSpy = spyOn(console, "error").mockImplementation((...parts) => {
    errors.push(parts.map(String).join(" "));
  });
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  try {
    const code = await dispatch(["clean", "--repo", repoDir, "--goal", goal]);
    return { code, err: errors.join("\n") };
  } finally {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  }
}

function cleanPaths(
  repoDir: string,
  goal: string,
): {
  runtimeDir: string;
  lockPath: string;
  ledgerPath: string;
} {
  const configs = loadConfigs(repoDir);
  const paths = resolveGoalPaths(configs, repoDir, goal);
  const runtimeDir = path.join(paths.worktreeRoot, ".factory-runtime");
  const lockPath = getRunLockPath(repoDir, `goal-${goal}`, { runtimeDir });
  return {
    runtimeDir,
    lockPath,
    ledgerPath: launchLedgerPathForLock(lockPath),
  };
}

describe("factory clean takeover recovery", () => {
  it("stops on an unavailable snapshot before destructive clean and lets the next clean recover", async () => {
    const goal = setupFlowRepo({ goal: "clean-recovery" });
    try {
      const { runtimeDir, lockPath, ledgerPath } = cleanPaths(
        goal.repo.dir,
        goal.goal,
      );
      writeStaleLock(lockPath, "dead-launch");
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(
        ledgerPath,
        `${JSON.stringify({ pgid: 999_999_999, startTime: "start:0" })}\n`,
        "utf8",
      );
      const leftover = path.join(goal.goalDir, "plan.md.tmp.123.abc");
      fs.writeFileSync(leftover, "left over\n");

      const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
      try {
        const stopped = await cleanWithCapture(goal.repo.dir, goal.goal);
        expect(stopped.code).toBe(1);
        expect(stopped.err).toContain("launch ledger reap unresolved");
        expect(stopped.err).toContain("process table unavailable");
      } finally {
        table.mockRestore();
      }
      expect(fs.existsSync(leftover)).toBe(true);
      expect(fs.existsSync(ledgerPath)).toBe(true);
      expect(
        isRunLockFree(goal.repo.dir, `goal-${goal.goal}`, { runtimeDir }).free,
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
        "dead-launch",
      );

      const cleaned = await cleanWithCapture(goal.repo.dir, goal.goal);
      expect(cleaned.code).toBe(0);
      expect(cleaned.err).toBe("");
      expect(fs.existsSync(leftover)).toBe(false);
      expect(fs.existsSync(ledgerPath)).toBe(false);
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 60_000);

  it("stops on an unreadable prior ledger without destructive clean and recovers on the next clean", async () => {
    const goal = setupFlowRepo({ goal: "clean-unreadable" });
    try {
      const { runtimeDir, lockPath, ledgerPath } = cleanPaths(
        goal.repo.dir,
        goal.goal,
      );
      writeStaleLock(lockPath, "dead-launch");
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, "{not-json\n", "utf8");
      const leftover = path.join(goal.goalDir, "plan.md.tmp.123.abc");
      fs.writeFileSync(leftover, "left over\n");

      const stopped = await cleanWithCapture(goal.repo.dir, goal.goal);
      expect(stopped.code).toBe(1);
      expect(stopped.err).toContain("launch ledger reap unresolved");
      expect(fs.existsSync(leftover)).toBe(true);
      expect(fs.readFileSync(ledgerPath, "utf8")).toBe("{not-json\n");
      expect(
        isRunLockFree(goal.repo.dir, `goal-${goal.goal}`, { runtimeDir }).free,
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
        "dead-launch",
      );

      fs.writeFileSync(ledgerPath, "", "utf8");
      const cleaned = await cleanWithCapture(goal.repo.dir, goal.goal);
      expect(cleaned.code).toBe(0);
      expect(cleaned.err).toBe("");
      expect(fs.existsSync(leftover)).toBe(false);
      expect(fs.existsSync(ledgerPath)).toBe(false);
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 60_000);

  it("stops on an unavailable marker snapshot before destructive clean and preserves the marker", async () => {
    const goal = setupFlowRepo({ goal: "clean-marker-recovery" });
    try {
      const { runtimeDir, lockPath, ledgerPath } = cleanPaths(
        goal.repo.dir,
        goal.goal,
      );
      writeStaleLock(lockPath, "dead-launch");
      const leftover = path.join(goal.goalDir, "plan.md.tmp.123.abc");
      fs.writeFileSync(leftover, "left over\n");

      const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
      try {
        const stopped = await cleanWithCapture(goal.repo.dir, goal.goal);
        expect(stopped.code).toBe(1);
        expect(stopped.err).toContain("launch takeover cleanup unresolved");
      } finally {
        table.mockRestore();
      }
      expect(fs.existsSync(leftover)).toBe(true);
      expect(
        isRunLockFree(goal.repo.dir, `goal-${goal.goal}`, { runtimeDir }).free,
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
        "dead-launch",
      );

      const cleaned = await cleanWithCapture(goal.repo.dir, goal.goal);
      expect(cleaned.code).toBe(0);
      expect(cleaned.err).toBe("");
      expect(fs.existsSync(leftover)).toBe(false);
      expect(fs.existsSync(ledgerPath)).toBe(false);
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 60_000);

  it("cleans with no prior work even when the process table is unavailable", async () => {
    const goal = setupFlowRepo({ goal: "clean-fresh-snapshot" });
    try {
      const leftover = path.join(goal.goalDir, "plan.md.tmp.123.abc");
      fs.writeFileSync(leftover, "left over\n");
      const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
      try {
        const result = await cleanWithCapture(goal.repo.dir, goal.goal);
        expect(result.code).toBe(0);
        expect(result.err).toBe("");
      } finally {
        table.mockRestore();
      }
      expect(fs.existsSync(leftover)).toBe(false);
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 60_000);
});
