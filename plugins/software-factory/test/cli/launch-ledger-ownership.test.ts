import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getRunLockPath } from "../../src/cli/lock.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { killPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

/** A detached `sleep` group whose pid is also its group id. */
function spawnSleepGroup(): number {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  child.unref();
  if (child.pid === undefined) throw new Error("sleep did not spawn");
  return child.pid;
}

describe("launch ledger signal ownership", () => {
  let root = "";
  let runtimeDir = "";
  const groups: number[] = [];

  beforeEach(() => {
    root = makeTmp("factory-ledger-ownership-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    setLaunchLedgerPath(undefined);
    killPids(groups.splice(0));
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Waits until the host reports `pid`'s opaque start token. */
  async function waitForStartToken(pid: number): Promise<string> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const token = hostOs().processStartTime(pid);
      if (token !== undefined) return token;
      await Bun.sleep(10);
    }
    throw new Error(`timed out waiting for pid ${pid}'s start token`);
  }

  /** Plants one ledger line under a lock path for `task`. */
  function writeLedger(
    task: string,
    entry: { pgid: number; startTime?: string },
  ): { lockPath: string; ledgerPath: string } {
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
    return { lockPath, ledgerPath };
  }

  it("spares a replacement that takes the pid before SIGTERM", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-sigterm-reuser", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let reads = 0;
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => {
        reads += 1;
        return reads === 1 ? started : "replacement";
      },
    );
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      startTime.mockRestore();
      killGroup.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a replacement that takes the pid during the grace", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-grace-reuser", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let reads = 0;
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => {
        reads += 1;
        return reads <= 2 ? started : "replacement";
      },
    );
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      startTime.mockRestore();
      killGroup.mockRestore();
    }
    expect(calls).toEqual([[sleepPid, "SIGTERM"]]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("stops an owned group that survives SIGTERM", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-owned-survivor", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
    }
    expect(calls).toEqual([
      [sleepPid, "SIGTERM"],
      [sleepPid, "SIGKILL"],
    ]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("keeps the ledger when a live group's ownership cannot be read", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-unreadable-owner", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      undefined,
    );
    let calls: unknown[][] = [];
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      calls = [...killGroup.mock.calls];
      startTime.mockRestore();
      killGroup.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(true);

    reapLaunchLedger(lockPath);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(await waitDead([sleepPid])).toEqual([]);
  });

  it("keeps the ledger when ownership becomes unreadable before SIGKILL", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-late-unreadable", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let reads = 0;
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => {
        reads += 1;
        return reads <= 2 ? started : undefined;
      },
    );
    let calls: unknown[][] = [];
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      calls = [...killGroup.mock.calls];
      startTime.mockRestore();
      killGroup.mockRestore();
    }
    expect(calls).toEqual([[sleepPid, "SIGTERM"]]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(true);

    reapLaunchLedger(lockPath);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(await waitDead([sleepPid])).toEqual([]);
  });

  it("retires a persisted entry with no token without signalling", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-legacy-entry", {
      pgid: sleepPid,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares the factory's own process group", () => {
    const self = hostOs()
      .processes()
      ?.find((proc) => proc.pid === process.pid);
    const token = hostOs().processStartTime(process.pid);
    expect(self).toBeDefined();
    expect(token).toBeDefined();
    if (self === undefined || token === undefined) return;

    const { lockPath, ledgerPath } = writeLedger("ledger-own-group", {
      pgid: self.pgid,
      startTime: token,
    });
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(hostOs().isProcessAlive(process.pid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});
