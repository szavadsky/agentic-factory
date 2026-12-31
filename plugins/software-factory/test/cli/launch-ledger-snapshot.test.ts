import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { getRunLockPath } from "../../src/kernel/lock.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  appendLaunchLedger,
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  removeLaunchLedgerEntry,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  registerChildGroup,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";
import { killPids, spawnSleepGroup } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

describe("launch ledger snapshot reap", () => {
  let root = "";
  let runtimeDir = "";
  const groups: number[] = [];

  beforeEach(() => {
    root = makeTmp("factory-ledger-snapshot-");
    runtimeDir = path.join(root, "rt");
  });

  afterEach(() => {
    setLaunchLedgerPath(undefined);
    killPids(groups.splice(0));
    removeTreeSync(root);
  });

  /** Plants one ledger line under a lock path for `task`. */
  function writeLedger(
    task: string,
    entry: { pgid: number; startedAt?: number; startTime?: string },
  ): { lockPath: string; ledgerPath: string } {
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
    return { lockPath, ledgerPath };
  }

  it("binds registration to the claim token when the pid is reused before the ledger append", () => {
    const task = "ledger-registration-pid-reuse";
    const lockPath = getRunLockPath(root, task, { runtimeDir });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    setLaunchLedgerPath(ledgerPath);

    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 222 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockImplementation(
      () => table,
    );
    let tokenReads = 0;
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => {
        tokenReads += 1;
        return tokenReads === 1 ? "original-token" : "replacement-token";
      },
    );
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let claim: ReturnType<typeof registerChildGroup>;
    let calls: unknown[][] = [];
    try {
      claim = registerChildGroup(410001);
      const entry = JSON.parse(fs.readFileSync(ledgerPath, "utf8").trim());
      expect(entry).toEqual({ pgid: 410001, startTime: "original-token" });

      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      unregisterChildGroup(claim);
      startTime.mockRestore();
      killGroup.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("reaps 1000 entries for 3 live pgids with one snapshot per signal phase", () => {
    const pgids = [410001, 410002, 410003];
    const startedAts = [1000, 2000, 3000];
    const lockPath = getRunLockPath(root, "ledger-many-entries", {
      runtimeDir,
    });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const slot = i % pgids.length;
      lines.push(
        JSON.stringify({ pgid: pgids[slot], startedAt: startedAts[slot] }),
      );
    }
    fs.writeFileSync(ledgerPath, `${lines.join("\n")}\n`, "utf8");

    const table = [
      ...pgids.map((pgid, index) => ({
        pid: pgid,
        pgid,
        ppid: 1,
        startedAt: startedAts[index],
      })),
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    let reads = 0;
    const processes = spyOn(hostOs(), "processes").mockImplementation(() => {
      reads += 1;
      return table;
    });
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      processes.mockRestore();
    }
    expect(reads).toBe(2);
    expect(calls).toEqual([
      [410001, "SIGTERM"],
      [410002, "SIGTERM"],
      [410003, "SIGTERM"],
      [410001, "SIGKILL"],
      [410002, "SIGKILL"],
      [410003, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a reused pid whose startedAt differs and proceeds", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-startedat-reuser", {
      pgid: 410001,
      startedAt: 111,
    });
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 222 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    let reads = 0;
    const processes = spyOn(hostOs(), "processes").mockImplementation(() => {
      reads += 1;
      return table;
    });
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(reads).toBe(1);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("keeps the ledger and signals nothing when the snapshot is unavailable", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-no-snapshot", {
      pgid: 410001,
      startedAt: 111,
    });
    const original = fs.readFileSync(ledgerPath, "utf8");
    const processes = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    let thrown: unknown;
    try {
      reapLaunchLedger(lockPath);
    } catch (error) {
      thrown = error;
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
      processes.mockRestore();
    }
    expect(thrown).toBeInstanceOf(LaunchLedgerUnresolvedError);
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(fs.readFileSync(ledgerPath, "utf8")).toBe(original);
  });

  it("unregistering past the ledger threshold compacts its entry and appends dedupe by pgid", () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const lockPath = getRunLockPath(root, "ledger-child-group", {
      runtimeDir,
    });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const readEntries = (): Array<{ pgid: number; startedAt?: number }> =>
      fs
        .readFileSync(ledgerPath, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map(
          (line) => JSON.parse(line) as { pgid: number; startedAt?: number },
        );

    setLaunchLedgerPath(ledgerPath);
    try {
      const staleClaim = registerChildGroup(sleepPid);
      const currentClaim = registerChildGroup(sleepPid);
      expect(
        readEntries().filter((entry) => entry.pgid === sleepPid),
      ).toHaveLength(1);

      appendLaunchLedger(sleepPid, undefined, 424242);
      expect(
        readEntries().filter((entry) => entry.pgid === sleepPid),
      ).toHaveLength(1);

      const otherPgid = 424243;
      appendLaunchLedger(otherPgid, undefined, 434343);
      expect(readEntries()).toHaveLength(2);

      unregisterChildGroup(staleClaim);
      expect(readEntries().map((entry) => entry.pgid)).toContain(sleepPid);
      expect(readEntries()).toHaveLength(2);

      unregisterChildGroup(currentClaim);
      // Below the compaction threshold unregistering does not rewrite the
      // ledger: both entries are still present, including sleepPid.
      expect(readEntries().map((entry) => entry.pgid)).toContain(sleepPid);
      expect(readEntries().map((entry) => entry.pgid)).toContain(otherPgid);
      expect(readEntries()).toHaveLength(2);

      const lines: string[] = [
        JSON.stringify({ pgid: sleepPid, startedAt: 424242 }),
        JSON.stringify({ pgid: otherPgid, startedAt: 434343 }),
      ];
      for (let i = 0; i < 68; i += 1) {
        lines.push(JSON.stringify({ pgid: 700000 + i, startedAt: 700000 + i }));
      }
      fs.writeFileSync(ledgerPath, `${lines.join("\n")}\n`, "utf8");
      expect(readEntries()).toHaveLength(70);

      removeLaunchLedgerEntry(sleepPid);
      const remaining = readEntries();
      expect(remaining.map((entry) => entry.pgid)).not.toContain(sleepPid);
      expect(remaining).toHaveLength(69);
      expect(remaining.map((entry) => entry.pgid)).toContain(otherPgid);
    } finally {
      setLaunchLedgerPath(undefined);
    }
  });

  it("keeps a POSIX group anchored to a captured startedAt member after the leader exits during grace", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-startedat-member", {
      pgid: 5005101,
      startedAt: 100,
    });
    const leader = { pid: 5005101, pgid: 5005101, ppid: 1, startedAt: 100 };
    const member = {
      pid: 5005102,
      pgid: 5005101,
      ppid: 5005101,
      startedAt: 200,
    };
    let table = [leader, member];
    const processes = spyOn(hostOs(), "processes").mockImplementation(
      () => table,
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockImplementation(
      (pgid) => table.some((row) => row.pgid === pgid),
    );
    const signals: [number, string][] = [];
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(
      (pgid, signal) => {
        signals.push([pgid, signal]);
        table = signal === "SIGTERM" ? [member] : [];
      },
    );
    try {
      reapLaunchLedger(lockPath);
    } finally {
      killGroup.mockRestore();
      isGroupAlive.mockRestore();
      processes.mockRestore();
    }
    expect(signals).toEqual([
      [5005101, "SIGTERM"],
      [5005101, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});
