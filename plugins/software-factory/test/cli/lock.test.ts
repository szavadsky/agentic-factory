import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MARKER_STALE_MS, processIdentity } from "@osdlc/file-lock";
import {
  acquireRunLock,
  getRunLockPath,
  isRunLockFree,
  type LockData,
} from "../../src/kernel/lock.js";
import {
  removeFileSync,
  removeTreeSync,
  renameSyncWithRetry,
} from "../../src/core/fs-retry.js";
import {
  appendLaunchLedger,
  launchLedgerPathForLock,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import { waitForStartToken } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

function markerPathFor(lockPath: string, raw: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(raw)
    .digest("hex")
    .slice(0, 24);
  return `${lockPath}.stale-${hash}`;
}

function writeAtomic(target: string, raw: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, raw, "utf8");
  renameSyncWithRetry(tmp, target);
}

function spawnSleeper(): { pid: number; kill: () => void } {
  const child = Bun.spawn(
    [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  return {
    pid: child.pid,
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    },
  };
}

describe("Run lock edge cases", () => {
  let root = "";
  let runtimeDir = "";
  const sleepers: Array<{ kill: () => void }> = [];

  beforeEach(() => {
    root = makeTmp("factory-lock-lib-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    for (const sleeper of sleepers.splice(0)) sleeper.kill();
    removeTreeSync(root);
  });

  it("re-reads lock state before takeover so a concurrent live lock is not clobbered", () => {
    const task = "reread-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const stalePid = 999_999_999;
    writeAtomic(
      lockPath,
      JSON.stringify({
        pid: stalePid,
        host: os.hostname(),
        start: new Date(0).toISOString(),
      }),
    );

    const liveChild = spawnSleeper();
    sleepers.push(liveChild);
    const livePayload = {
      pid: liveChild.pid,
      host: os.hostname(),
      start: new Date().toISOString(),
      startedAt: processIdentity(liveChild.pid),
      token: "live-holder-token",
    };

    const originalKill = process.kill.bind(process);
    let injected = false;
    const killSpy = spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: string | number,
    ) => {
      if (pid === stalePid && signal === 0 && !injected) {
        injected = true;
        // Another claimant replaced the stale lock before takeover unlinks it.
        writeAtomic(lockPath, JSON.stringify(livePayload, null, 2));
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return originalKill(pid, signal);
    }) as typeof process.kill);

    let takeovers = 0;
    try {
      const handle = acquireRunLock(root, task, {
        runtimeDir,
        onTakeover: () => {
          takeovers++;
        },
      });
      expect(injected).toBe(true);
      expect(handle).toBeNull();
      expect(takeovers).toBe(0);
      const onDisk = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      expect(onDisk.pid).toBe(liveChild.pid);
      expect(onDisk.token).toBe("live-holder-token");
    } finally {
      killSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "recovers from a crash-left takeover marker without operator cleanup",
    () => {
      const task = "stale-marker-task";
      const lockPath = getRunLockPath(root, task, { runtimeDir });
      const staleRaw = JSON.stringify({
        pid: 999_999_999,
        host: os.hostname(),
        start: new Date(0).toISOString(),
      });
      writeAtomic(lockPath, staleRaw);

      const markerPath = markerPathFor(lockPath, staleRaw);
      fs.writeFileSync(markerPath, "", "utf8");
      const expired = new Date(Date.now() - MARKER_STALE_MS - 1_000);
      fs.utimesSync(markerPath, expired, expired);

      const events: Array<{ previousLock?: LockData; newLock: LockData }> = [];
      const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const handle = acquireRunLock(root, task, {
          runtimeDir,
          onTakeover: (info) => events.push(info),
        });
        expect(handle).not.toBeNull();
        expect(fs.existsSync(markerPath)).toBe(false);
        expect(events).toHaveLength(1);
        expect(events[0]?.previousLock?.pid).toBe(999_999_999);
        const current = JSON.parse(
          fs.readFileSync(lockPath, "utf8"),
        ) as LockData;
        expect(current.pid).toBe(process.pid);
        expect(current.startedAt).toBe(processIdentity(process.pid));
        handle?.release();
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it("waits when a fresh takeover marker indicates an active reaper", () => {
    const task = "fresh-marker-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const staleRaw = JSON.stringify({
      pid: 999_999_999,
      host: os.hostname(),
      start: new Date(0).toISOString(),
    });
    writeAtomic(lockPath, staleRaw);

    const markerPath = markerPathFor(lockPath, staleRaw);
    fs.writeFileSync(markerPath, "", "utf8");

    const handle = acquireRunLock(root, task, { runtimeDir });
    expect(handle).toBeNull();
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(999_999_999);
  });

  it("treats a reused PID with an older start identity as stale", () => {
    const liveChild = spawnSleeper();
    sleepers.push(liveChild);

    const task = "reused-pid-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeAtomic(
      lockPath,
      JSON.stringify({
        pid: liveChild.pid,
        host: os.hostname(),
        start: new Date(0).toISOString(),
        startedAt: "start:1000000000000",
      }),
    );

    expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handle = acquireRunLock(root, task, { runtimeDir });
      expect(handle).not.toBeNull();
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(
        process.pid,
      );
      handle?.release();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.skipIf(process.platform !== "win32")(
    "records the host start time and holds matching or absent start times while an older one is stale",
    async () => {
      const liveChild = spawnSleeper();
      sleepers.push(liveChild);
      const start = await waitForStartToken(liveChild.pid);
      const task = "reused-pid-host-start";
      const lockPath = getRunLockPath(root, task, { runtimeDir });
      const base = {
        pid: liveChild.pid,
        host: os.hostname(),
        start: new Date().toISOString(),
      };

      writeAtomic(lockPath, JSON.stringify({ ...base, startedAt: start }));
      expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(false);
      expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();

      const older = `start:${Date.parse(start) - 60_000}`;
      writeAtomic(lockPath, JSON.stringify({ ...base, startedAt: older }));
      expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);

      writeAtomic(lockPath, JSON.stringify(base));
      expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(false);
      expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();

      removeFileSync(lockPath);
      const handle = acquireRunLock(root, task, { runtimeDir });
      expect(handle).not.toBeNull();
      const written = JSON.parse(fs.readFileSync(lockPath, "utf8")) as LockData;
      expect(written.startedAt).toBe(hostOs().processStartTime(process.pid));
      handle?.release();
    },
  );

  it.skipIf(process.platform === "win32")(
    "treats a reused PID across Linux boot/tick identity as stale while respecting a live holder",
    () => {
      const liveChild = spawnSleeper();
      sleepers.push(liveChild);
      const liveIdentity = processIdentity(liveChild.pid);
      expect(liveIdentity).not.toBeNull();

      const task = "live-and-linux-reuse";
      const lockPath = getRunLockPath(root, task, { runtimeDir });

      // Live holder with matching process identity keeps the lock.
      writeAtomic(
        lockPath,
        JSON.stringify({
          pid: liveChild.pid,
          host: os.hostname(),
          start: new Date().toISOString(),
          startedAt: liveIdentity,
        }),
      );
      expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(false);
      expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();

      if (process.platform === "linux" && liveIdentity?.startsWith("linux:")) {
        const [, bootId] = liveIdentity.split(":");
        // Same PID on an earlier tick in this boot or a prior boot is reused, never live.
        for (const staleId of [
          `linux:${bootId}:1`,
          "linux:00000000-0000-0000-0000-000000000000:1",
        ]) {
          writeAtomic(
            lockPath,
            JSON.stringify({
              pid: liveChild.pid,
              host: os.hostname(),
              start: new Date(0).toISOString(),
              startedAt: staleId,
            }),
          );
          expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(true);
        }
      }
    },
  );

  it("does not release another holder's lock after takeover and respects other-host locks", () => {
    const task = "token-and-host";
    const lockPath = getRunLockPath(root, task, { runtimeDir });

    const first = acquireRunLock(root, task, { runtimeDir });
    expect(first).not.toBeNull();

    // Simulate the lock being taken over by another holder with a different token.
    writeAtomic(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        start: new Date().toISOString(),
        startedAt: processIdentity(process.pid),
        token: "replacement-token",
      }),
    );
    first?.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    // A lock held by another host is never taken over locally.
    writeAtomic(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        host: "remote-host.invalid",
        start: new Date(0).toISOString(),
      }),
    );
    expect(isRunLockFree(root, task, { runtimeDir }).free).toBe(false);
    expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();
  });

  it("holds off on a fresh corrupt lock and takes over an aged corrupt lock", () => {
    const task = "corrupt-lock";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    writeAtomic(lockPath, "{not-valid-json");

    expect(acquireRunLock(root, task, { runtimeDir })).toBeNull();

    const aged = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, aged, aged);

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handle = acquireRunLock(root, task, { runtimeDir });
      expect(handle).not.toBeNull();
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as LockData;
      expect(current.pid).toBe(process.pid);
      handle?.release();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stops appending to a launched ledger once its lock is released", () => {
    const task = "launch-ledger-task";
    const lockPath = getRunLockPath(root, task, { runtimeDir });

    const handle = acquireRunLock(root, task, { runtimeDir });
    expect(handle).not.toBeNull();

    const ledgerPath = launchLedgerPathForLock(lockPath);
    handle?.release();

    // Ensure a clean slate so we can tell whether the append recreates it.
    removeFileSync(ledgerPath);

    appendLaunchLedger(424_242, "424242");

    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});
