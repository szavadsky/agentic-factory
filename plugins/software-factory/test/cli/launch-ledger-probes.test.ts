import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processIdentity } from "@osdlc/file-lock";
import {
  acquireRunLock,
  getRunLockPath,
  isRunLockFree,
} from "../../src/cli/lock.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  launchLedgerPathForLock,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { errno } from "../core/os-test-helpers.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { writeStaleLock } from "../helpers/lock-fixture.js";
import { killPids, waitDead } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

function spawnSleeper(): number {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  if (child.pid === undefined) throw new Error("sleep did not spawn");
  child.unref();
  return child.pid;
}

describe("launch ledger probe ownership", () => {
  let root = "";
  let runtimeDir = "";
  const groups: number[] = [];
  const handles: Array<{ release: () => void }> = [];

  beforeEach(() => {
    root = makeTmp("factory-launch-ledger-probe-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    for (const handle of handles.splice(0).reverse()) handle.release();
    setLaunchLedgerPath(undefined);
    killPids(groups.splice(0));
    removeTree(root);
  });

  it("keeps a live goal run lock and its ledger through an uncertain macOS probe", () => {
    const task = "goal-probe-live";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    const sleepPid = spawnSleeper();
    groups.push(sleepPid);
    const startedAt = processIdentity(process.pid);
    const lockRaw = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      start: new Date().toISOString(),
      launchId: "live-launch",
      ...(startedAt === null ? {} : { startedAt }),
    });
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, lockRaw, "utf8");
    const ledgerRaw = `${JSON.stringify({
      pgid: sleepPid,
      startTime: hostOs().processStartTime(sleepPid),
    })}\n`;
    fs.writeFileSync(ledgerPath, ledgerRaw, "utf8");
    const eperm = () => {
      throw errno("EPERM");
    };
    const probeError = () => {
      throw new Error("probe failed");
    };
    for (const probe of [
      darwinProbeOs({ signal: eperm }),
      darwinProbeOs({ signal: probeError }),
      darwinProbeOs({ status: () => "", signal: () => {} }),
      darwinProbeOs({ status: () => "", signal: eperm }),
      darwinProbeOs({ status: () => "", signal: probeError }),
    ]) {
      const alive = spyOn(hostOs(), "isProcessAlive").mockImplementation(
        (pid) => probe.isProcessAlive(pid),
      );
      try {
        expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(false);
        expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();
      } finally {
        alive.mockRestore();
      }
    }
    expect(fs.readFileSync(lockPath, "utf8")).toBe(lockRaw);
    expect(fs.readFileSync(ledgerPath, "utf8")).toBe(ledgerRaw);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
  });

  it("takes over a zombie goal run lock read by ps and reaps its ledger", async () => {
    const task = "goal-probe-zombie";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    const sleepPid = spawnSleeper();
    groups.push(sleepPid);
    writeStaleLock(lockPath, "zombie-launch");
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({
        pgid: sleepPid,
        startTime: hostOs().processStartTime(sleepPid),
      })}\n`,
      "utf8",
    );
    const probe = darwinProbeOs({
      status: (pid) => (pid === 999_999_999 ? "Z+\n" : ""),
      signal: () => {},
    });
    const alive = spyOn(hostOs(), "isProcessAlive").mockImplementation((pid) =>
      probe.isProcessAlive(pid),
    );
    let handle: ReturnType<typeof acquireRunLock> | undefined;
    try {
      handle = acquireRunLock(root, task, { runtimeDir });
    } finally {
      alive.mockRestore();
    }
    expect(handle).not.toBeNull();
    expect(handle?.tookOver).toBe(true);
    if (handle) handles.push(handle);
    expect(await waitDead([sleepPid])).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  }, 30_000);

  it("takes over a goal run lock whose holder is absent through the macOS signal probe", async () => {
    const task = "goal-probe-absent";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    const sleepPid = spawnSleeper();
    groups.push(sleepPid);
    writeStaleLock(lockPath, "absent-launch");
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({
        pgid: sleepPid,
        startTime: hostOs().processStartTime(sleepPid),
      })}\n`,
      "utf8",
    );
    const probe = darwinProbeOs({ status: () => "" });
    const alive = spyOn(hostOs(), "isProcessAlive").mockImplementation((pid) =>
      probe.isProcessAlive(pid),
    );
    let handle: ReturnType<typeof acquireRunLock> | undefined;
    try {
      handle = acquireRunLock(root, task, { runtimeDir });
    } finally {
      alive.mockRestore();
    }
    expect(handle).not.toBeNull();
    expect(handle?.tookOver).toBe(true);
    if (handle) handles.push(handle);
    expect(await waitDead([sleepPid])).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  }, 30_000);
});
