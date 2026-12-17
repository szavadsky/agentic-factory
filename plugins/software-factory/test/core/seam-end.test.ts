import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { newSeamId, seamMarker } from "../../src/core/seam-marker.js";
import {
  endSeam,
  SeamCleanupUnresolvedError,
  reapGateProcesses,
  seamTreeMembers,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import type { CapturedGroup, SeamRoot } from "../../src/core/types.js";
import { killPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
function spawnSleeper(cwd: string): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (child.pid === undefined) throw new Error("sleeper did not spawn");
  return child.pid;
}
function liveGroupProof(pid: number): CapturedGroup {
  const info = (hostOs().processes() ?? []).find((proc) => proc.pid === pid);
  if (info?.startedAt !== undefined)
    return { pgid: pid, identity: { pid, startedAt: info.startedAt } };
  const token = hostOs().processStartTime(pid);
  return {
    pgid: pid,
    identity: token === undefined ? undefined : { pid, token },
  };
}
// A just-spawned sleeper can lag its spawn call under load (Windows spawn
// ~1.3s idle, ~10s loaded), so capturing identity or asserting liveness
// before this poll races the spawn instead of testing endSeam.
async function waitForVisible(pids: number[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const table = hostOs().processes() ?? [];
    const visible = new Set(table.map((proc) => proc.pid));
    const missing = pids.filter(
      (pid) => !visible.has(pid) || !hostOs().isProcessAlive(pid),
    );
    if (missing.length === 0) return;
    if (Date.now() >= deadline)
      throw new Error(
        `timed out waiting for pids to become visible: ${pids.join(", ")}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
function proc(
  pid: number,
  ppid: number,
  startedAt?: number,
  pgid: number = pid,
): OsProcess {
  return startedAt === undefined
    ? { pid, ppid, pgid }
    : { pid, ppid, pgid, startedAt };
}
const ROOT: SeamRoot = { pid: 100, spawnedAt: 1000, endedAt: 2000 };
/** Records `killGroup` calls and reports a group dead once killed. */
function spyKills(onKill?: (pgid: number) => void): {
  kills: Array<[number, NodeJS.Signals]>;
  restore: () => void;
} {
  const kills: Array<[number, NodeJS.Signals]> = [];
  const dead = new Set<number>();
  const killSpy = spyOn(hostOs(), "killGroup").mockImplementation(
    (pgid, signal) => {
      kills.push([pgid, signal]);
      dead.add(pgid);
      onKill?.(pgid);
    },
  );
  const aliveSpy = spyOn(hostOs(), "isGroupAlive").mockImplementation(
    (pgid) => !dead.has(pgid),
  );
  return {
    kills,
    restore: () => {
      killSpy.mockRestore();
      aliveSpy.mockRestore();
    },
  };
}

describe("seamTreeMembers", () => {
  it("reaps an exited leader's live child and grandchild inside the window", () => {
    const processes = [proc(101, 100, 1200), proc(102, 101, 1500)];
    expect(seamTreeMembers(processes, [ROOT], new Set())).toEqual([101, 102]);
  });

  it("spares a stale orphan that started before the spawn, subtree included", () => {
    const processes = [
      proc(101, 100, 900),
      proc(102, 101, 1200),
      proc(103, 100, 1200),
    ];

    expect(seamTreeMembers(processes, [ROOT], new Set())).toEqual([103]);
  });

  it("spares a live reuser on the leader pid and its child", () => {
    const processes = [
      proc(101, 100, 1200),
      proc(102, 101, 1500),
      proc(100, 1, 2500),
      proc(103, 100, 2600),
    ];

    expect(seamTreeMembers(processes, [ROOT], new Set())).toEqual([101, 102]);
  });

  it("spares another live seam's tree and the factory's own process", () => {
    const processes = [
      proc(101, 100, 1200),
      proc(300, 101, 1300),
      proc(301, 300, 1400),
      proc(999, 101, 1300),
      proc(998, 999, 1400),
    ];

    expect(seamTreeMembers(processes, [ROOT], new Set([300, 999]))).toEqual([
      101,
    ]);
  });

  it("walks two roots, each by its own window", () => {
    const setup: SeamRoot = { pid: 10, spawnedAt: 100, endedAt: 500 };
    const processes = [
      proc(11, 10, 300),
      proc(10, 1, 600),
      proc(12, 10, 700),
      proc(101, 100, 1200),
    ];

    expect(seamTreeMembers(processes, [setup, ROOT], new Set())).toEqual([
      11, 101,
    ]);
  });

  it("spares a descendant that started before its parent", () => {
    const processes = [proc(101, 100, 1500), proc(102, 101, 1200)];

    expect(seamTreeMembers(processes, [ROOT], new Set())).toEqual([101]);
  });

  it("reaps nothing on a POSIX-shaped table without startedAt", () => {
    const processes = [proc(101, 1, undefined, 100)];

    expect(seamTreeMembers(processes, [ROOT], new Set())).toEqual([]);
  });
});

describe("endSeam", () => {
  // Spawn+taskkill latency under load can exceed the old 15s timeout (solo
  // run: body took 27541ms, bun timeout fired mid-body and
  // dangling-process cleanup killed the live sleeper before its assertion).
  it("kills the leader and captured tree on abnormal end, releases tracking, and spares other live seams", async () => {
    const dir = makeTmp("seam-end-abnormal-");
    const leaderSeam = newSeamId();
    const liveSeam = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const capturedPid = spawnSleeper(dir);
    const livePid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, leaderSeam);
    const releaseLive = trackSeamGroup(dir, livePid, liveSeam);
    let released = false;
    const processTable = spyOn(hostOs(), "processes");

    try {
      await waitForVisible([leaderPid, capturedPid, livePid]);
      await endSeam({
        seamId: leaderSeam,
        pid: leaderPid,
        captured: [liveGroupProof(capturedPid)],
        abnormal: true,
        roots: [
          {
            pid: leaderPid,
            spawnedAt: Date.now() - 5_000,
            endedAt: Date.now(),
          },
        ],
        release: () => {
          released = true;
          releaseLeader();
        },
      });

      expect(processTable.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(released).toBe(true);
      expect(await waitDead([leaderPid, capturedPid], 30_000)).toEqual([]);
      expect(hostOs().isProcessAlive(livePid)).toBe(true);
    } finally {
      processTable.mockRestore();
      releaseLeader();
      releaseLive();
      killPids([leaderPid, capturedPid, livePid]);
    }
  }, 60_000);

  it("reaps the ancestry tree on normal end and spares the reused root pid tree", async () => {
    const seamId = newSeamId();
    const table = [
      proc(101, 100, 1200),
      proc(102, 101, 1500),
      proc(100, 1, 2500),
      proc(103, 100, 2600),
    ];
    let current = table;
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => current,
    );
    const { kills, restore } = spyKills((pgid) => {
      current = current.filter((item) => item.pgid !== pgid);
    });
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: 100,
        roots: [ROOT],
        captured: [],
        abnormal: false,
        release: () => {
          released = true;
        },
      });

      expect(released).toBe(true);
      expect(kills).toEqual([
        [101, "SIGTERM"],
        [102, "SIGTERM"],
      ]);
    } finally {
      restore();
      processTable.mockRestore();
    }
  }, 15_000);

  it("abnormal end spares a root pid's reuser and its children while reaping the genuine child", async () => {
    const seamId = newSeamId();
    // root 100 exited in [1000,2000], a reuser holds it from 2500 with child 102, 101 is the leader's own child from the window
    const table = [
      proc(100, 1, 2500),
      proc(102, 100, 2600),
      proc(101, 100, 1200),
    ];
    let current = table;
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => current,
    );
    const { kills, restore } = spyKills((pgid) => {
      current = current.filter((item) => item.pgid !== pgid);
    });
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: 100,
        roots: [ROOT],
        captured: [
          { pgid: 100, identity: { pid: 100, startedAt: 1100 } },
          { pgid: 102, identity: { pid: 102, startedAt: 1130 } },
          { pgid: 101, identity: { pid: 101, startedAt: 1200 } },
        ],
        abnormal: true,
        release: () => {
          released = true;
        },
      });

      expect(released).toBe(true);
      expect(kills).toEqual([[101, "SIGTERM"]]);
    } finally {
      restore();
      processTable.mockRestore();
    }
  }, 15_000);

  it("kills the genuine child and spares the captured replacement across two roots on abnormal end", async () => {
    const seamId = newSeamId();
    const laterRoot: SeamRoot = { pid: 200, spawnedAt: 1500, endedAt: 3000 };
    const table = [
      proc(100, 1, 2500),
      proc(300, 1, 2500),
      proc(301, 300, 2600),
      proc(101, 100, 1200),
    ];
    let current = table;
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => current,
    );
    const { kills, restore } = spyKills((pgid) => {
      current = current.filter((item) => item.pgid !== pgid);
    });
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: 100,
        roots: [ROOT, laterRoot],
        captured: [{ pgid: 300, identity: { pid: 300, startedAt: 1300 } }],
        abnormal: true,
        release: () => {
          released = true;
        },
      });

      expect(released).toBe(true);
      expect(kills).toEqual([[101, "SIGTERM"]]);
    } finally {
      restore();
      processTable.mockRestore();
    }
  }, 15_000);

  it("kills the exited leader's group on abnormal end of a POSIX-shaped table", async () => {
    const seamId = newSeamId();
    let current = [proc(201, 1, undefined, 100)];
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => (pid === 201 ? "member-start" : undefined),
    );
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => current,
    );
    const { kills, restore } = spyKills((pgid) => {
      current = current.filter((item) => item.pgid !== pgid);
    });
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: 100,
        roots: [ROOT],
        captured: [],
        abnormal: true,
        release: () => {
          released = true;
        },
      });

      expect(released).toBe(true);
      expect(kills).toEqual([[100, "SIGTERM"]]);
    } finally {
      restore();
      startTime.mockRestore();
      processTable.mockRestore();
    }
  }, 15_000);

  it("kills nothing on normal end of a POSIX-shaped table", async () => {
    const seamId = newSeamId();
    const table = [proc(201, 1, undefined, 100)];
    const processTable = spyOn(hostOs(), "processes").mockReturnValue(table);
    const { kills, restore } = spyKills();
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: 100,
        roots: [ROOT],
        captured: [],
        abnormal: false,
        release: () => {
          released = true;
        },
      });

      expect(released).toBe(true);
      expect(kills).toEqual([]);
    } finally {
      restore();
      processTable.mockRestore();
    }
  }, 15_000);

  it("on a failed settlement read, releases tracking, throws unresolved, kills nothing, and stays unresolved for the untracked dir", async () => {
    const dir = makeTmp("seam-end-failed-read-");
    const seamId = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, seamId);
    await waitForVisible([leaderPid]);
    let released = false;
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => undefined,
    );
    const killGroup = spyOn(hostOs(), "killGroup");
    try {
      await expect(
        endSeam({
          seamId,
          pid: leaderPid,
          captured: [liveGroupProof(leaderPid)],
          abnormal: true,
          roots: [],
          release: () => {
            released = true;
            releaseLeader();
          },
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      expect(released).toBe(true);
      expect(killGroup.mock.calls).toEqual([]);
      expect(hostOs().isProcessAlive(leaderPid)).toBe(true);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(killGroup.mock.calls).toEqual([]);
      processTable.mockImplementation(() => []);
      await reapGateProcesses(dir);
      expect(killGroup.mock.calls).toEqual([]);
      expect(hostOs().isProcessAlive(leaderPid)).toBe(true);
    } finally {
      processTable.mockRestore();
      killGroup.mockRestore();
      releaseLeader();
      killPids([leaderPid]);
    }
  }, 60_000);

  it("removal after a failed snapshot spares a replacement on the recorded pgid and reaps the marked member", async () => {
    const dir = makeTmp("seam-end-stale-pgid-");
    const seamId = newSeamId();
    const releaseLeader = trackSeamGroup(dir, 500, seamId);
    let current: OsProcess[] | undefined;
    const spy = spyOn(hostOs(), "processes").mockImplementation(() => current);
    const { kills, restore } = spyKills((pgid) => {
      current = current?.filter((item) => item.pgid !== pgid);
    });
    try {
      await expect(
        endSeam({
          seamId,
          pid: 500,
          abnormal: true,
          roots: [],
          release: releaseLeader,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      current = [
        proc(500, 1, 9000, 500),
        { ...proc(501, 500, 9100, 501), seam: seamMarker(seamId) },
      ];
      await reapGateProcesses(dir);
      expect(kills).toEqual([[501, "SIGTERM"]]);
    } finally {
      restore();
      spy.mockRestore();
      releaseLeader();
    }
  }, 15_000);

  it("settles clean and kills nothing on a verified empty snapshot", async () => {
    const dir = makeTmp("seam-end-empty-");
    const seamId = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, seamId);
    await waitForVisible([leaderPid]);
    let released = false;
    const processTable = spyOn(hostOs(), "processes").mockImplementation(
      () => [],
    );
    const killGroup = spyOn(hostOs(), "killGroup");
    try {
      await endSeam({
        seamId,
        pid: leaderPid,
        captured: [],
        abnormal: false,
        roots: [],
        release: () => {
          released = true;
          releaseLeader();
        },
      });
      expect(released).toBe(true);
      expect(killGroup.mock.calls).toEqual([]);
      expect(hostOs().isProcessAlive(leaderPid)).toBe(true);
      await reapGateProcesses(dir);
      expect(killGroup.mock.calls).toEqual([]);
    } finally {
      processTable.mockRestore();
      killGroup.mockRestore();
      releaseLeader();
      killPids([leaderPid]);
    }
  }, 60_000);
});
