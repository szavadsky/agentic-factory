import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireRunLock,
  getRunLockPath,
  isRunLockFree,
} from "../../src/kernel/lock.js";
import {
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import { LaunchTakeoverUnresolvedError } from "../../src/core/seam-registry.js";
import {
  acquireLaunchLock,
  reapTakeoverBackstop,
} from "../../src/kernel/launch-setup.js";
import type { LaunchSetup } from "../../src/kernel/launch-setup-types.js";
import type { RunGoalOptions } from "../../src/kernel/launch-types.js";
import { writeStaleLock } from "../helpers/lock-fixture.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";

describe("launch takeover recovery", () => {
  let root = "";
  let runtimeDir = "";
  const handles: Array<{ release: () => void }> = [];

  beforeEach(() => {
    root = makeTmp("factory-takeover-recovery-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    for (const handle of handles.splice(0).reverse()) handle.release();
    setLaunchLedgerPath(undefined);
    disposeTree(root);
  });

  it("stops on an unreadable prior ledger and preserves it and the launch marker for the next claim", () => {
    const task = "ledger-unreadable-takeover-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeStaleLock(lockPath, "prior-launch");
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(ledgerPath, { recursive: true });

    expect(() => acquireRunLock(root, task, { runtimeDir })).toThrow(
      LaunchLedgerUnresolvedError,
    );
    expect(fs.statSync(ledgerPath).isDirectory()).toBe(true);
    expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
      "prior-launch",
    );

    fs.rmdirSync(ledgerPath);
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 999_999_999, startTime: "start:0" })}\n`,
      "utf8",
    );
    const next = acquireRunLock(root, task, { runtimeDir });
    expect(next).not.toBeNull();
    expect(next?.tookOver).toBe(true);
    expect(next?.previousLaunchId).toBe("prior-launch");
    if (next) handles.push(next);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("stops on a corrupt prior ledger and leaves it intact until the next claim recovers", () => {
    const task = "ledger-corrupt-takeover-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeStaleLock(lockPath, "prior-launch");
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, "{not-json\n", "utf8");

    expect(() => acquireRunLock(root, task, { runtimeDir })).toThrow(
      LaunchLedgerUnresolvedError,
    );
    expect(fs.readFileSync(ledgerPath, "utf8")).toBe("{not-json\n");
    expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
      "prior-launch",
    );

    fs.writeFileSync(ledgerPath, "", "utf8");
    const next = acquireRunLock(root, task, { runtimeDir });
    expect(next).not.toBeNull();
    expect(next?.tookOver).toBe(true);
    expect(next?.previousLaunchId).toBe("prior-launch");
    if (next) handles.push(next);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("stops a fresh claim whose preserved ledger needs an unavailable snapshot", () => {
    const task = "ledger-fresh-snapshot-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 999_999_999, startTime: "start:0" })}\n`,
      "utf8",
    );

    const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      expect(() => acquireRunLock(root, task, { runtimeDir })).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      table.mockRestore();
    }
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);

    const next = acquireRunLock(root, task, { runtimeDir });
    expect(next).not.toBeNull();
    expect(next?.tookOver).toBe(false);
    if (next) handles.push(next);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("claims and clears without a process-table read when there is no prior ledger work", () => {
    const task = "ledger-no-prior-work-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    const processes = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      expect(() => reapLaunchLedger(lockPath)).not.toThrow();
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, "", "utf8");
      expect(() => reapLaunchLedger(lockPath)).not.toThrow();
      expect(fs.existsSync(ledgerPath)).toBe(false);
      const handle = acquireRunLock(root, task, { runtimeDir });
      expect(handle).not.toBeNull();
      if (handle) handles.push(handle);
      expect(processes.mock.calls).toEqual([]);
    } finally {
      processes.mockRestore();
    }
  });

  it("rejects an unavailable marker snapshot and preserves the launch marker for the next launch", async () => {
    const goal = "marker-recovery";
    const setup = {
      target: { root },
      paths: { worktreeRoot: path.join(root, "wt") },
    } as LaunchSetup;
    const goalRuntimeDir = path.join(root, "wt", ".factory-runtime");
    const lockPath = getRunLockPath(root, `goal-${goal}`, {
      runtimeDir: goalRuntimeDir,
    });
    writeStaleLock(lockPath, "dead-launch-marker");

    const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      await expect(
        acquireLaunchLock({ goal } as RunGoalOptions, setup),
      ).rejects.toThrow(LaunchTakeoverUnresolvedError);
    } finally {
      table.mockRestore();
    }
    expect(
      isRunLockFree(root, `goal-${goal}`, { runtimeDir: goalRuntimeDir }).free,
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
      "dead-launch-marker",
    );

    const next = await acquireLaunchLock({ goal } as RunGoalOptions, setup);
    handles.push(next.lock);
    next.uninstall?.();
    expect(next.lock.tookOver).toBe(true);
    expect(next.lock.previousLaunchId).toBe("dead-launch-marker");
  });

  it("requires a snapshot for a recorded launch id but not for an absent one", async () => {
    const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      await expect(reapTakeoverBackstop(undefined)).resolves.toBeUndefined();
      await expect(reapTakeoverBackstop("dead-launch")).rejects.toThrow(
        LaunchTakeoverUnresolvedError,
      );
    } finally {
      table.mockRestore();
    }
  });
});
