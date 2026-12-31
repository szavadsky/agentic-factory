import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireRunLock, getRunLockPath } from "../../src/kernel/lock.js";
import { renameSyncWithRetry } from "../../src/core/fs-retry.js";
import {
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  acquireLaunchLock,
  reapTakeoverBackstop,
} from "../../src/kernel/launch-setup.js";
import type { LaunchSetup } from "../../src/kernel/launch-setup-types.js";
import type { RunGoalOptions } from "../../src/kernel/launch-types.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import {
  killPids,
  waitDead,
  waitForCondition,
  waitForPid,
} from "../helpers/process.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";

const SRC = path.resolve(import.meta.dir, "../../src");

/**
 * Windows exposes neither a process's cwd nor its environment, so its
 * `processes()` carries no `OsProcess.seam`: a marker reap finds nothing.
 */
const NO_SEAM = process.platform === "win32";

// A freshly spawned bun process has to boot, import the TS sources and write
// its pid file before the helper can see it; on cold or loaded machines that
// routinely outlasts the helper's 5s default, so budget far more time.
const LAUNCH_STARTUP_MS = scaledWaitMs(20_000);

function spawnSleepGroup(cwd?: string, marker?: string): number {
  const child = spawn("sleep", ["30"], {
    detached: true,
    stdio: "ignore",
    cwd,
    ...(marker === undefined
      ? {}
      : { env: { ...process.env, FACTORY_SEAM: marker } }),
  });
  child.unref();
  if (child.pid === undefined) throw new Error("sleep did not spawn");
  return child.pid;
}

/** Waits until the host reports each pid's marker; exec can trail spawn. */
async function waitForMarkers(pids: number[]): Promise<void> {
  const deadline = Date.now() + scaledWaitMs(5_000);
  while (Date.now() < deadline) {
    const table = hostOs().processes() ?? [];
    if (pids.every((pid) => table.find((p) => p.pid === pid)?.seam)) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for seam markers");
}

function writeAtomic(target: string, raw: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, raw, "utf8");
  renameSyncWithRetry(tmp, target);
}

function writeStaleLock(lockPath: string, launchId?: string): void {
  writeAtomic(
    lockPath,
    JSON.stringify({
      pid: 999_999_999,
      host: os.hostname(),
      start: new Date(0).toISOString(),
      ...(launchId === undefined ? {} : { launchId }),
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
    disposeTree(root);
  });

  it("reaps a SIGKILLed launch's ledgered group on stale-lock takeover", async () => {
    const task = "ledger-reap-task";
    const pidFile = path.join(root, "child.pid");
    const memberFile = path.join(root, "member.pid");
    const lockUrl = pathToFileURL(path.join(SRC, "kernel/lock.ts")).href;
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
      const childPid = await waitForPid(pidFile, LAUNCH_STARTUP_MS);
      const memberPid = await waitForPid(memberFile, LAUNCH_STARTUP_MS);
      groups.push(childPid, memberPid);
      const lockPath = getRunLockPath(root, task, { runtimeDir });
      const ledgerPath = launchLedgerPathForLock(lockPath);
      await waitForCondition(() => {
        if (!fs.existsSync(ledgerPath)) return false;
        const line =
          fs.readFileSync(ledgerPath, "utf8").trim().split("\n").at(-1) ?? "";
        return line.endsWith("}") && line.includes(`"pgid":${childPid}`);
      }, "launch ledger entry");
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

  it("signals nothing and keeps the ledger when the process table is unavailable", async () => {
    const task = "ledger-unavailable-task";
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const startTime = hostOs().processStartTime(sleepPid);
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: sleepPid, startTime })}\n`,
      "utf8",
    );

    const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      table.mockRestore();
    }
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(true);

    reapLaunchLedger(lockPath);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    if (startTime !== undefined) {
      expect(await waitDead([sleepPid])).toEqual([]);
    }
  });

  it("stops on an unavailable snapshot, releases the claim, and lets the next claim recover", async () => {
    const task = "ledger-unresolved-takeover-task";
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeStaleLock(lockPath, "prior-launch");
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const startTime = hostOs().processStartTime(sleepPid);
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: sleepPid, startTime })}\n`,
      "utf8",
    );

    const table = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      expect(() => acquireRunLock(root, task, { runtimeDir })).toThrow(
        LaunchLedgerUnresolvedError,
      );
      expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
      expect(fs.existsSync(ledgerPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).launchId).toBe(
        "prior-launch",
      );

      expect(() => acquireRunLock(root, task, { runtimeDir })).toThrow(
        LaunchLedgerUnresolvedError,
      );
      expect(fs.existsSync(ledgerPath)).toBe(true);
    } finally {
      table.mockRestore();
    }

    const next = acquireRunLock(root, task, { runtimeDir });
    expect(next).not.toBeNull();
    expect(next?.tookOver).toBe(true);
    expect(next?.previousLaunchId).toBe("prior-launch");
    if (next) handles.push(next);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    if (startTime !== undefined) {
      expect(await waitDead([sleepPid])).toEqual([]);
    }
  });

  it("clears the ledger without signalling on a verified empty table", () => {
    const task = "ledger-empty-table-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 999_999_999, startTime: "start:0" })}\n`,
      "utf8",
    );

    const processes = spyOn(hostOs(), "processes").mockReturnValue([]);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    try {
      reapLaunchLedger(lockPath);
    } finally {
      processes.mockRestore();
      killGroup.mockRestore();
    }
    expect(killGroup.mock.calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("takes over on a verified empty table without an unresolved stop", async () => {
    const task = "ledger-empty-table-takeover-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeStaleLock(lockPath);
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 999_999_999, startTime: "start:0" })}\n`,
      "utf8",
    );

    const processes = spyOn(hostOs(), "processes").mockReturnValue([]);
    try {
      const handle = acquireRunLock(root, task, { runtimeDir });
      if (handle) handles.push(handle);
      expect(handle?.tookOver).toBe(true);
      expect(fs.existsSync(ledgerPath)).toBe(false);
    } finally {
      processes.mockRestore();
    }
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

  it.skipIf(NO_SEAM)(
    "sweeps the dead launch's marked processes outside any goal dir, sparing other launches and unmarked helpers",
    async () => {
      const outside = path.join(root, "elsewhere");
      const goalCheckout = path.join(root, "wt", "demo-checkout");
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(goalCheckout, { recursive: true });

      const deadMarked = spawnSleepGroup(outside, "dead-launch:s1");
      const otherLaunch = spawnSleepGroup(outside, "other-launch:s1");
      const unmarkedHelper = spawnSleepGroup(goalCheckout);
      groups.push(deadMarked, otherLaunch, unmarkedHelper);
      await waitForMarkers([deadMarked, otherLaunch]);

      await reapTakeoverBackstop("dead-launch");

      expect(await waitDead([deadMarked])).toEqual([]);
      expect(hostOs().isProcessAlive(otherLaunch)).toBe(true);
      expect(hostOs().isProcessAlive(unmarkedHelper)).toBe(true);
    },
  );

  it.skipIf(NO_SEAM)(
    "sweeps nothing when the dead lock recorded no launch id",
    async () => {
      const marked = spawnSleepGroup(root, "dead-launch:s1");
      groups.push(marked);
      await waitForMarkers([marked]);

      await reapTakeoverBackstop(undefined);

      expect(hostOs().isProcessAlive(marked)).toBe(true);
    },
  );

  // POSIX only: the escapee detaches through `perl -MPOSIX`'s setsid, and
  // Windows exposes no seam marker for the marker-only takeover to find.
  it.skipIf(NO_SEAM)(
    "kills a SIGKILLed launch's marked escapee outside the goal dirs through acquireLaunchLock",
    async () => {
      const goal = "marked-takeover";
      const goalRuntimeDir = path.join(root, "wt", ".factory-runtime");
      const pidFile = path.join(root, "escapee.pid");
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside, { recursive: true });
      const lockUrl = pathToFileURL(path.join(SRC, "kernel/lock.ts")).href;
      const envUrl = pathToFileURL(path.join(SRC, "core/env.ts")).href;
      const inner = `cd ${outside}; echo $$ > ${pidFile}; exec sleep 30`;
      const script = `(async () => {
      const { spawn } = await import("node:child_process");
      const { acquireRunLock } = await import(${JSON.stringify(lockUrl)});
      const { childEnv } = await import(${JSON.stringify(envUrl)});
      const lock = acquireRunLock(${JSON.stringify(root)}, ${JSON.stringify(`goal-${goal}`)}, {
        runtimeDir: ${JSON.stringify(goalRuntimeDir)},
      });
      if (!lock) process.exit(1);
      const child = spawn("perl", ["-MPOSIX", "-e", "POSIX::setsid(); exec @ARGV", "sh", "-c", ${JSON.stringify(inner)}], {
        env: childEnv({ seam: "turn-1" }),
        stdio: "ignore",
      });
      child.unref();
      setTimeout(() => {}, 30000);
    })().catch((err) => { console.error(err); process.exit(1); });`;
      const launch = Bun.spawn([process.execPath, "-e", script], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      });
      try {
        const escapee = await waitForPid(pidFile, LAUNCH_STARTUP_MS);
        groups.push(escapee);
        launch.kill("SIGKILL");
        expect(await waitDead([launch.pid])).toEqual([]);
        expect(hostOs().isProcessAlive(escapee)).toBe(true);

        const lock = await acquireLaunchLock(
          { goal } as RunGoalOptions,
          {
            target: { root },
            paths: { worktreeRoot: path.join(root, "wt") },
          } as LaunchSetup,
        );
        handles.push(lock.lock);
        expect(lock.lock.tookOver).toBe(true);
        expect(await waitDead([escapee])).toEqual([]);
      } finally {
        try {
          launch.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    },
  );
});
