import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { getRunLockPath } from "../../src/cli/lock.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { killPids, spawnSleepGroup } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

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
  entry: { pgid: number; startedAt?: number; startTime?: string },
): { lockPath: string; ledgerPath: string } {
  const lockPath = getRunLockPath(root, task, { runtimeDir });
  const ledgerPath = launchLedgerPathForLock(lockPath);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
  return { lockPath, ledgerPath };
}

describe("launch ledger signal ownership", () => {
  it("spares a replacement that takes the pid before SIGTERM", async () => {
    const sleepPid = spawnSleepGroup();
    groups.push(sleepPid);
    const started = await waitForStartToken(sleepPid);
    const { lockPath, ledgerPath } = writeLedger("ledger-sigterm-reuser", {
      pgid: sleepPid,
      startTime: started,
    });

    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      "replacement",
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

  it("spares a live group whose legacy token is unreadable and clears the ledger", async () => {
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

  it("spares a group whose ownership becomes unreadable before SIGKILL", async () => {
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
        return reads === 1 ? started : undefined;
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

describe("launch ledger stored identity conflicts", () => {
  it("spares a group whose stored start identities conflict", () => {
    const { lockPath, ledgerPath } = writeLedger("ledger-conflicting-stored", {
      pgid: 4101,
      startedAt: 111,
      startTime: "recorded-token",
    });
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 111 },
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
      pgid: 4101,
      startedAt: 111,
      startTime: "matching-token",
    });
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 222 },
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
      `${JSON.stringify({ pgid: 4101, startedAt: 111 })}\n${JSON.stringify({ pgid: 4101, startedAt: 222 })}\n`,
      "utf8",
    );
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 222 },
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
      `${JSON.stringify({ pgid: 4101, startedAt: 111, startTime: "original-token" })}\n${JSON.stringify({ pgid: 4101, startedAt: 222, startTime: "original-token" })}\n`,
      "utf8",
    );
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 111 },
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
      `${JSON.stringify({ pgid: 4101, startedAt: 111, startTime: "first-token" })}\n${JSON.stringify({ pgid: 4101, startedAt: 111, startTime: "second-token" })}\n`,
      "utf8",
    );
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 111 },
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
      pgid: 4101,
      startedAt: 111,
      startTime: "original-token",
    });
    const table = [
      { pid: 4101, pgid: 4101, ppid: 1, startedAt: 111 },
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
      [4101, "SIGTERM"],
      [4101, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});
