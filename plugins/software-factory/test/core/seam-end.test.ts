import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  endSeam,
  reapGateProcesses,
  SeamCleanupUnresolvedError,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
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

describe("endSeam", () => {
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
      await endSeam({
        seamId: leaderSeam,
        pid: leaderPid,
        captured: [capturedPid],
        abnormal: true,
        release: () => {
          released = true;
          releaseLeader();
        },
      });

      expect(processTable.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(released).toBe(true);
      expect(await waitDead([leaderPid, capturedPid])).toEqual([]);
      expect(hostOs().isProcessAlive(livePid)).toBe(true);
    } finally {
      processTable.mockRestore();
      releaseLeader();
      releaseLive();
      killPids([leaderPid, capturedPid, livePid]);
    }
  }, 15_000);

  it("skips tree reap on normal end while still releasing tracking", async () => {
    const dir = makeTmp("seam-end-normal-");
    const seamId = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, seamId);
    let released = false;

    try {
      await endSeam({
        seamId,
        pid: leaderPid,
        captured: [],
        abnormal: false,
        release: () => {
          released = true;
          releaseLeader();
        },
      });

      expect(released).toBe(true);
      expect(hostOs().isProcessAlive(leaderPid)).toBe(true);
    } finally {
      releaseLeader();
      killPids([leaderPid]);
    }
  }, 15_000);

  it("skips tree reap and still releases when pid is missing or invalid", async () => {
    const seamId = newSeamId();
    let releases = 0;

    await endSeam({
      seamId,
      pid: undefined,
      captured: [],
      abnormal: true,
      release: () => {
        releases += 1;
      },
    });
    await endSeam({
      seamId,
      pid: 1,
      captured: [],
      abnormal: true,
      release: () => {
        releases += 1;
      },
    });

    expect(releases).toBe(2);
  }, 15_000);

  it("on a failed settlement read, releases tracking, throws unresolved, kills nothing, and stays unresolved for the untracked dir", async () => {
    const dir = makeTmp("seam-end-failed-read-");
    const seamId = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, seamId);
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
          captured: [leaderPid],
          abnormal: true,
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
  }, 15_000);

  it("settles clean and kills nothing on a verified empty snapshot", async () => {
    const dir = makeTmp("seam-end-empty-");
    const seamId = newSeamId();
    const leaderPid = spawnSleeper(dir);
    const releaseLeader = trackSeamGroup(dir, leaderPid, seamId);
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
  }, 15_000);
});
