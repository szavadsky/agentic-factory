import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireRunLock, getRunLockPath } from "../../src/cli/lock.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  launchLedgerPathForLock,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { reapTakeoverBackstop } from "../../src/kernel/launch-setup.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { killPids, waitDead, waitForPid } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const SRC = path.resolve(import.meta.dir, "../../src");

function spawnSleepGroup(cwd?: string): number {
  const child = spawn("sleep", ["30"], {
    detached: true,
    stdio: "ignore",
    cwd,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("sleep did not spawn");
  return child.pid;
}

function writeAtomic(target: string, raw: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, raw, "utf8");
  fs.renameSync(tmp, target);
}

function writeStaleLock(lockPath: string): void {
  writeAtomic(
    lockPath,
    JSON.stringify({
      pid: 999_999_999,
      host: os.hostname(),
      start: new Date(0).toISOString(),
    }),
  );
}

describe("launch ledger reap", () => {
  let root = "";
  let runtimeDir = "";
  const groups: number[] = [];
  const handles: Array<{ release: () => void }> = [];

  beforeEach(() => {
    root = makeTmp("factory-launch-ledger-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    for (const handle of handles.splice(0).reverse()) handle.release();
    setLaunchLedgerPath(undefined);
    killPids(groups.splice(0));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reaps a SIGKILLed launch's ledgered group on stale-lock takeover", async () => {
    const task = "ledger-reap-task";
    const pidFile = path.join(root, "child.pid");
    const memberFile = path.join(root, "member.pid");
    const lockUrl = pathToFileURL(path.join(SRC, "cli/lock.ts")).href;
    const shutdownUrl = pathToFileURL(path.join(SRC, "core/shutdown.ts")).href;
    const script = `(async () => {
      const fs = await import("node:fs");
      const { spawn } = await import("node:child_process");
      const { acquireRunLock } = await import(${JSON.stringify(lockUrl)});
      const { registerChildGroup } = await import(${JSON.stringify(shutdownUrl)});
      const lock = acquireRunLock(${JSON.stringify(root)}, ${JSON.stringify(task)}, {
        runtimeDir: ${JSON.stringify(runtimeDir)},
      });
      if (!lock) process.exit(1);
      const child = spawn("sh", ["-c", "sleep 30 & echo $! > $1; exec sleep 30", "sh", ${JSON.stringify(memberFile)}], { detached: true, stdio: "ignore" });
      registerChildGroup(child.pid);
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setTimeout(() => {}, 30000);
    })().catch((err) => { console.error(err); process.exit(1); });`;
    const launch = Bun.spawn([process.execPath, "-e", script], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    });
    try {
      const childPid = await waitForPid(pidFile);
      const memberPid = await waitForPid(memberFile);
      groups.push(childPid, memberPid);
      const lockPath = getRunLockPath(root, task, { runtimeDir });
      const ledgerPath = launchLedgerPathForLock(lockPath);
      await Bun.sleep(50);
      expect(fs.existsSync(ledgerPath)).toBe(true);
      const entry = JSON.parse(
        fs.readFileSync(ledgerPath, "utf8").trim().split("\n").at(-1) ?? "",
      );
      expect(entry.pgid).toBe(childPid);
      expect(entry.startTime).toBe(hostOs().processStartTime(childPid));

      launch.kill("SIGKILL");
      expect(await waitDead([launch.pid])).toEqual([]);

      const handle = acquireRunLock(root, task, { runtimeDir });
      expect(handle).not.toBeNull();
      expect(handle?.tookOver).toBe(true);
      if (handle) handles.push(handle);
      expect(await waitDead([childPid, memberPid])).toEqual([]);
      expect(fs.existsSync(ledgerPath)).toBe(false);
    } finally {
      try {
        launch.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });

  it("leaves a reused pid with a different start time untouched on takeover", async () => {
    const task = "ledger-reused-pid-task";
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeStaleLock(lockPath);
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: sleepPid, startTime: "not-this-process" })}\n`,
      "utf8",
    );

    const handle = acquireRunLock(root, task, { runtimeDir });
    expect(handle).not.toBeNull();
    expect(handle?.tookOver).toBe(true);
    if (handle) handles.push(handle);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("causes no reap while the lock owner is live", async () => {
    const task = "ledger-live-owner-task";
    const owner = acquireRunLock(root, task, { runtimeDir });
    expect(owner).not.toBeNull();
    if (owner) handles.push(owner);
    // The second claim must fail, so plant the would-be stray in the
    // owner's ledger and confirm the failed claim neither kills nor clears.
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({
        pgid: sleepPid,
        startTime: hostOs().processStartTime(sleepPid),
      })}\n`,
      "utf8",
    );

    expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(true);
  });

  it("reaps takeover strays in the goal's own dirs but spares the shared worktree root", async () => {
    const sharedRoot = path.join(root, "wt");
    const goalCheckout = path.join(sharedRoot, "demo-checkout");
    const taskTree = path.join(sharedRoot, "demo-tasks", "some-task");
    const otherGoal = path.join(sharedRoot, "other-tasks", "some-task");
    for (const dir of [goalCheckout, taskTree, otherGoal]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const paths = {
      goalDir: path.join(root, "goals", "demo"),
      goalCheckout,
    } as KernelRuntime["paths"];

    const checkoutPid = spawnSleepGroup(goalCheckout);
    const taskPid = spawnSleepGroup(taskTree);
    const sharedPid = spawnSleepGroup(otherGoal);
    groups.push(checkoutPid, taskPid, sharedPid);

    await reapTakeoverBackstop({ paths });

    expect(await waitDead([checkoutPid, taskPid])).toEqual([]);
    expect(hostOs().isProcessAlive(sharedPid)).toBe(true);
  });
});
