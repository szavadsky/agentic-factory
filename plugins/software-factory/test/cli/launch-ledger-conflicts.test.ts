import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { getRunLockPath } from "../../src/kernel/lock.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  launchLedgerPathForLock,
  reapLaunchLedger,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import { makeTmp } from "../helpers/tmp.js";

let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = makeTmp("factory-ledger-conflicts-");
  runtimeDir = path.join(root, "rt");
});

afterEach(() => {
  removeTreeSync(root);
});
describe("launch ledger stored identity conflicts", () => {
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

  it("spares a group whose stored start identities conflict", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-conflicting-stored", {
      pgid: 410001,
      startedAt: 111,
      startTime: "recorded-token",
    });
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 111 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "replacement-token",
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      startTime.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a group when startedAt differs even though the token matches", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-conflicting-start", {
      pgid: 410001,
      startedAt: 111,
      startTime: "matching-token",
    });
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 222 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "matching-token",
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      startTime.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a group whose stored entries disagree on identity", () => {
    const lockPath = getRunLockPath(root, "ledger-conflicting-entries", {
      runtimeDir,
    });
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 410001, startedAt: 111 })}\n${JSON.stringify({ pgid: 410001, startedAt: 222 })}\n`,
      "utf8",
    );
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 222 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a group whose duplicate entries conflict on startedAt even when the live process matches the first", () => {
    const lockPath = getRunLockPath(
      root,
      "ledger-conflicting-entries-first-started-at",
      {
        runtimeDir,
      },
    );
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 410001, startedAt: 111, startTime: "original-token" })}\n${JSON.stringify({ pgid: 410001, startedAt: 222, startTime: "original-token" })}\n`,
      "utf8",
    );
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 111 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "original-token",
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      startTime.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("spares a group whose duplicate entries conflict on startTime even when the live process matches the first", () => {
    const lockPath = getRunLockPath(
      root,
      "ledger-conflicting-entries-first-start-time",
      {
        runtimeDir,
      },
    );
    const ledgerPath = launchLedgerPathForLock(lockPath);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ pgid: 410001, startedAt: 111, startTime: "first-token" })}\n${JSON.stringify({ pgid: 410001, startedAt: 111, startTime: "second-token" })}\n`,
      "utf8",
    );
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 111 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "first-token",
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      startTime.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("signals a verified original whose stored identities agree", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-confirmed-original", {
      pgid: 410001,
      startedAt: 111,
      startTime: "original-token",
    });
    const table = [
      { pid: 410001, pgid: 410001, ppid: 1, startedAt: 111 },
      { pid: process.pid, pgid: process.pid, ppid: 1, startedAt: 9999 },
    ];
    const processes = spyOn(hostOs(), "processes").mockReturnValue(table);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "original-token",
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    let calls: unknown[][] = [];
    try {
      reapLaunchLedger(lockPath);
      calls = [...killGroup.mock.calls];
    } finally {
      isGroupAlive.mockRestore();
      killGroup.mockRestore();
      startTime.mockRestore();
      processes.mockRestore();
    }
    expect(calls).toEqual([
      [410001, "SIGTERM"],
      [410001, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("retires when a leader vanishes between the snapshot and identity read", () => {
    const leaderPid = 4701;
    const { lockPath, ledgerPath } = writeLedger("ledger-vanished-leader", {
      pgid: leaderPid,
      startTime: "leader-token",
    });
    const processes = spyOn(hostOs(), "processes").mockReturnValue([
      { pid: leaderPid, ppid: 1, pgid: leaderPid },
    ]);
    const processStartTime = spyOn(
      hostOs(),
      "processStartTime",
    ).mockReturnValue(undefined);
    const alive = spyOn(hostOs(), "isProcessAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    try {
      reapLaunchLedger(lockPath);
    } finally {
      processes.mockRestore();
      processStartTime.mockRestore();
      alive.mockRestore();
      killGroup.mockRestore();
    }
    expect(killGroup.mock.calls).toEqual([]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});
