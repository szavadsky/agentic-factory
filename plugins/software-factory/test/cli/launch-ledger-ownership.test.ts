import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { getRunLockPath } from "../../src/kernel/lock.js";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import {
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../../src/core/launch-ledger.js";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { killPids, spawnSleepGroup, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

/** Builds a process-table row for `fakeLedgerTable`. */
function proc(pid: number, ppid: number, pgid: number): OsProcess {
  return { pid, ppid, pgid };
}

// Fake pids must be above any pid a host hands out (Linux caps at 4194304): the
// reaper spares the group holding the test process's own pid.
/**
 * Replaces the host process table with a fake one. Start tokens are only
 * reported while the pid is in the table; `killGroup` records signals and
 * invokes the handler registered via `onKill`.
 */
function fakeLedgerTable(initial: OsProcess[], tokens: Map<number, string>) {
  let table = [...initial];
  const tokenMap = new Map(tokens);
  const signals: [number, string][] = [];
  let killHandler: ((pgid: number, signal: string) => void) | undefined;

  const processes = spyOn(hostOs(), "processes").mockImplementation(() =>
    table.map((entry) => ({ ...entry })),
  );
  const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockImplementation(
    (pgid: number) => table.some((entry) => entry.pgid === pgid),
  );
  const isProcessAlive = spyOn(hostOs(), "isProcessAlive").mockImplementation(
    (pid: number) => table.some((entry) => entry.pid === pid),
  );
  const processStartTime = spyOn(
    hostOs(),
    "processStartTime",
  ).mockImplementation((pid: number) =>
    table.some((entry) => entry.pid === pid) ? tokenMap.get(pid) : undefined,
  );
  const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(
    (pgid: number, signal: string) => {
      signals.push([pgid, signal]);
      killHandler?.(pgid, signal);
    },
  );

  return {
    signals,
    set(next: OsProcess[]) {
      table = [...next];
    },
    setToken(pid: number, token: string | undefined) {
      if (token === undefined) tokenMap.delete(pid);
      else tokenMap.set(pid, token);
    },
    onKill(handler: (pgid: number, signal: string) => void) {
      killHandler = handler;
    },
    restore() {
      processes.mockRestore();
      isGroupAlive.mockRestore();
      isProcessAlive.mockRestore();
      processStartTime.mockRestore();
      killGroup.mockRestore();
    },
  };
}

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
  removeTreeSync(root);
});

/** Waits until the host reports `pid`'s opaque start token. */
async function waitForStartToken(pid: number): Promise<string> {
  const deadline = Date.now() + scaledWaitMs(5_000);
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
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      calls = [...killGroup.mock.calls];
      killGroup.mockRestore();
    }
    expect(calls).toEqual([
      [sleepPid, "SIGTERM"],
      [sleepPid, "SIGKILL"],
    ]);
    expect(hostOs().isProcessAlive(sleepPid)).toBe(true);
    expect(fs.existsSync(ledgerPath)).toBe(true);

    reapLaunchLedger(lockPath);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(await waitDead([sleepPid])).toEqual([]);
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
        return reads === 1 ? started : undefined;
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

describe("launch ledger member continuity", () => {
  it("clears the ledger only once stopped when a member anchors the group after the leader exits during grace", () => {
    const leader = proc(410001, 1, 410001);
    const member = proc(410002, 410001, 410001);
    const { lockPath, ledgerPath } = writeLedger("ledger-member-anchor", {
      pgid: 410001,
      startTime: "leader-token",
    });
    const fake = fakeLedgerTable(
      [leader, member],
      new Map([
        [410001, "leader-token"],
        [410002, "member-token"],
      ]),
    );
    fake.onKill((_pgid, signal) => {
      if (signal === "SIGTERM") fake.set([member]);
      else fake.set([]);
    });
    try {
      reapLaunchLedger(lockPath);
    } finally {
      fake.restore();
    }
    expect(fake.signals).toEqual([
      [410001, "SIGTERM"],
      [410001, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("anchors the group SIGKILL on a verified member even when the leader pid is reused during grace", () => {
    const leader = proc(5004301, 1, 5004301);
    const member = proc(5004302, 5004301, 5004301);
    const { lockPath, ledgerPath } = writeLedger(
      "ledger-member-reused-leader",
      {
        pgid: 5004301,
        startTime: "leader-token",
      },
    );
    const fake = fakeLedgerTable(
      [leader, member],
      new Map([
        [5004301, "leader-token"],
        [5004302, "member-token"],
      ]),
    );
    fake.onKill((_pgid, signal) => {
      if (signal === "SIGTERM") {
        fake.set([proc(5004301, 1, 5004301), member]);
        fake.setToken(5004301, "replacement");
      } else fake.set([]);
    });
    try {
      reapLaunchLedger(lockPath);
    } finally {
      fake.restore();
    }
    expect(fake.signals).toEqual([
      [5004301, "SIGTERM"],
      [5004301, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("keeps the ledger when member proof is unreadable at SIGKILL", () => {
    const leader = proc(5004401, 1, 5004401);
    const member = proc(5004402, 5004401, 5004401);
    const { lockPath, ledgerPath } = writeLedger("ledger-member-unreadable", {
      pgid: 5004401,
      startTime: "leader-token",
    });
    const fake = fakeLedgerTable(
      [leader, member],
      new Map([
        [5004401, "leader-token"],
        [5004402, "member-token"],
      ]),
    );
    fake.onKill((_pgid, signal) => {
      if (signal === "SIGTERM") {
        fake.set([member]);
        fake.setToken(5004402, undefined);
      }
    });
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      fake.restore();
    }
    expect(fake.signals).toEqual([[5004401, "SIGTERM"]]);
    expect(fs.existsSync(ledgerPath)).toBe(true);
  });

  it("keeps the ledger when SIGKILL leaves the group alive", () => {
    const leader = proc(5004501, 1, 5004501);
    const member = proc(5004502, 5004501, 5004501);
    const { lockPath, ledgerPath } = writeLedger("ledger-kill-survivor", {
      pgid: 5004501,
      startTime: "leader-token",
    });
    const fake = fakeLedgerTable(
      [leader, member],
      new Map([
        [5004501, "leader-token"],
        [5004502, "member-token"],
      ]),
    );
    fake.onKill((_pgid, signal) => {
      if (signal === "SIGTERM") fake.set([member]);
    });
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      fake.restore();
    }
    expect(fake.signals).toEqual([
      [5004501, "SIGTERM"],
      [5004501, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(true);
  });

  it("keeps takeover unresolved when ledger removal fails after a verified stop", () => {
    const leader = proc(5004601, 1, 5004601);
    const member = proc(5004602, 5004601, 5004601);
    const { lockPath, ledgerPath } = writeLedger("ledger-removal-failure", {
      pgid: 5004601,
      startTime: "leader-token",
    });
    const fake = fakeLedgerTable(
      [leader, member],
      new Map([
        [5004601, "leader-token"],
        [5004602, "member-token"],
      ]),
    );
    fake.onKill((_pgid, signal) => {
      if (signal === "SIGTERM") fake.set([member]);
      else {
        fake.set([]);
        removeFileSync(ledgerPath);
        fs.mkdirSync(ledgerPath, { recursive: true });
      }
    });
    try {
      expect(() => reapLaunchLedger(lockPath)).toThrow(
        LaunchLedgerUnresolvedError,
      );
    } finally {
      fake.restore();
    }
    expect(fake.signals).toEqual([
      [5004601, "SIGTERM"],
      [5004601, "SIGKILL"],
    ]);
    expect(fs.existsSync(ledgerPath)).toBe(true);
  });
});
