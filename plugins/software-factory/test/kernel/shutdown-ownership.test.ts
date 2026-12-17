import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { waitForPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import {
  maySignalClaim,
  maySignalGroup,
  registerChildGroup,
  terminateAllChildGroups,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";
import type { ChildGroupClaim } from "../../src/core/types.js";

/** A leader that leaves a detached survivor holding its stdio open, then idles. */
const PIPE_HOLDING_LEADER = [
  'import { spawn } from "node:child_process";',
  'import fs from "node:fs";',
  "const [survivorPidFile] = process.argv.slice(1);",
  'const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {',
  "  detached: true,",
  '  stdio: "inherit",',
  "});",
  "fs.writeFileSync(survivorPidFile, String(survivor.pid));",
  "setInterval(() => {}, 1000);",
].join("\n");

async function removeDir(dir: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (true) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`Failed to remove ${dir}`);
      await Bun.sleep(20);
    }
  }
}

describe("child group ownership at shutdown", () => {
  it("a reused leader pid is not signalled by the shutdown grace", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_903;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let claim: ChildGroupClaim | undefined;
    let firstSignal = true;
    os.processStartTime = (target) =>
      target === pid
        ? firstSignal
          ? "leader"
          : "reuser"
        : originalStartTime(target);
    claim = registerChildGroup(pid);
    os.killGroup = (pgid, signal) => {
      signals.push({ pgid, signal });
      if (pgid === pid && signal === "SIGTERM") firstSignal = false;
    };
    try {
      await terminateAllChildGroups(20);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual(["SIGTERM"]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(claim);
    }
  });

  it("a leader that exits during the grace with its pipes held gets no SIGKILL", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const dir = makeTmp("shutdown-exit-");
    const survivorPidFile = path.join(dir, "survivor.pid");
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let leaderPid: number | undefined;
    let survivorPid: number | undefined;
    let running: Promise<unknown> | undefined;
    try {
      // An unchanged token proves only the observed exit can retire the entry.
      os.processStartTime = () => "leader";
      running = runProcess({
        cmd: [process.execPath, "-e", PIPE_HOLDING_LEADER, survivorPidFile],
        cwd: dir,
        timeoutSec: 60,
        onSpawn: (pid) => {
          leaderPid = pid;
        },
      });
      [survivorPid] = await waitForPids(survivorPidFile);
      if (leaderPid === undefined) throw new Error("leader pid missing");
      const leader = leaderPid;
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        if (pgid === leader && signal === "SIGTERM") {
          process.kill(leader, "SIGKILL");
        }
      };
      await terminateAllChildGroups(40);
      expect(
        signals.some(
          (call) => call.pgid === leader && call.signal === "SIGTERM",
        ),
      ).toBe(true);
      expect(
        signals.filter(
          (call) => call.pgid === leader && call.signal === "SIGKILL",
        ),
      ).toEqual([]);
      await running;
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      if (survivorPid !== undefined) {
        try {
          process.kill(survivorPid, "SIGKILL");
        } catch {
          // Already gone.
        }
        await waitDead([survivorPid]);
      }
      await removeDir(dir);
    }
  }, 20_000);

  it("a reused group is not signalable after its start time changes", async () => {
    const os = hostOs();
    const originalStartTime = os.processStartTime;
    const pid = 999_904;
    try {
      os.processStartTime = () => "reuser";
      expect(maySignalGroup(pid, "leader")).toBe(false);
      expect(maySignalGroup(pid, undefined)).toBe(false);
      os.processStartTime = () => "leader";
      expect(maySignalGroup(pid, "leader")).toBe(true);
    } finally {
      os.processStartTime = originalStartTime;
    }
  });

  it("a stale unregister leaves a replacement claim under the same pid registered and signalable", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_905;
    let current = "leader";
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let first: ChildGroupClaim | undefined;
    let replacement: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      first = registerChildGroup(pid);
      current = "reuser";
      replacement = registerChildGroup(pid);
      unregisterChildGroup(first);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
      };
      await terminateAllChildGroups(0);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
      signals.length = 0;
      await terminateAllChildGroups(0);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual([]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(replacement);
    }
  });

  it("a claim re-registered during the grace is not retired by the stale snapshot", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_906;
    const current = "leader";
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let reRegistered = false;
    let first: ChildGroupClaim | undefined;
    let replacement: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      first = registerChildGroup(pid);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        if (pgid === pid && signal === "SIGTERM" && !reRegistered) {
          replacement = registerChildGroup(pid);
          reRegistered = true;
        }
      };
      await terminateAllChildGroups(20);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual(["SIGTERM"]);
      const beforeSecond = signals.length;
      await terminateAllChildGroups(0);
      expect(
        signals
          .slice(beforeSecond)
          .filter((call) => call.pgid === pid)
          .map((call) => call.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(first);
      unregisterChildGroup(replacement);
    }
  });

  it("a leader whose token no longer matches captures and signals no descendant group", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const dir = makeTmp("shutdown-stale-");
    const survivorPidFile = path.join(dir, "survivor.pid");
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let leaderPid: number | undefined;
    let survivorPid: number | undefined;
    let running: Promise<unknown> | undefined;
    try {
      os.processStartTime = () => "leader";
      running = runProcess({
        cmd: [process.execPath, "-e", PIPE_HOLDING_LEADER, survivorPidFile],
        cwd: dir,
        timeoutSec: 60,
        onSpawn: (pid) => {
          leaderPid = pid;
        },
      });
      [survivorPid] = await waitForPids(survivorPidFile);
      if (leaderPid === undefined) throw new Error("leader pid missing");
      const leader = leaderPid;
      os.processStartTime = (target) =>
        target === leader ? "reuser" : originalStartTime(target);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        originalKillGroup(pgid, signal);
      };
      await terminateAllChildGroups(10);
      expect(signals.some((call) => call.pgid === leader)).toBe(false);
      expect(signals.some((call) => call.pgid === survivorPid)).toBe(false);
      let alive = true;
      try {
        process.kill(survivorPid!, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(true);
      try {
        process.kill(leader, "SIGKILL");
      } catch {
        // Already gone.
      }
      if (survivorPid !== undefined) {
        try {
          process.kill(survivorPid, "SIGKILL");
        } catch {
          // Already gone.
        }
        await waitDead([survivorPid]);
      }
      await waitDead([leader]);
      await running;
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      if (survivorPid !== undefined) {
        try {
          process.kill(survivorPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      if (leaderPid !== undefined) {
        try {
          process.kill(leaderPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await removeDir(dir);
    }
  }, 20_000);

  it("a tokenless claim cannot unregister a replacement under the same pid", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_907;
    let current: string | undefined;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let first: ChildGroupClaim | undefined;
    let replacement: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      current = undefined;
      first = registerChildGroup(pid);
      current = "replacement";
      replacement = registerChildGroup(pid);
      // The first owner saw no token, so only its claim identity can tell the
      // delayed callback from a replacement.
      unregisterChildGroup(first);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
      };
      await terminateAllChildGroups(0);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(replacement);
    }
  });

  it("a tokenless claim retires on its own exit and never authorizes a signal", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_908;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let claim: ChildGroupClaim | undefined;
    try {
      os.processStartTime = () => undefined;
      claim = registerChildGroup(pid);
      expect(claim).toBeDefined();
      expect(maySignalClaim(claim)).toBe(false);
      unregisterChildGroup(claim);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
      };
      await terminateAllChildGroups(0);
      expect(signals).toEqual([]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(claim);
    }
  });

  it("a captured descendant keeps the start identity its tree snapshot observed", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const originalProcesses = os.processes;
    const originalIsGroupAlive = os.isGroupAlive;
    const leaderPid = 999_910;
    const survivorPid = 999_911;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let snapshots = 0;
    let claim: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) => {
        if (target === leaderPid) return "leader";
        // A later lookup by number names the pid's replacement.
        if (target === survivorPid) return "replacement";
        return originalStartTime(target);
      };
      claim = registerChildGroup(leaderPid);
      os.processes = () => {
        snapshots += 1;
        // The capture snapshot proves the survivor's start; every later read
        // sees a reuser of its pid.
        const survivorStart = snapshots === 1 ? 2_000 : 9_000;
        return [
          { pid: leaderPid, ppid: 1, pgid: leaderPid, startedAt: 1_000 },
          {
            pid: survivorPid,
            ppid: leaderPid,
            pgid: survivorPid,
            startedAt: survivorStart,
          },
        ];
      };
      os.isGroupAlive = () => true;
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
      };
      await terminateAllChildGroups(0);
      expect(
        signals
          .filter((call) => call.pgid === survivorPid)
          .map((call) => call.signal),
      ).toEqual([]);
      expect(signals.some((call) => call.pgid === leaderPid)).toBe(true);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      os.processes = originalProcesses;
      os.isGroupAlive = originalIsGroupAlive;
      unregisterChildGroup(claim);
    }
  });

  noSignalTimeoutReapCase();
});

describe("descendant groups during shutdown", () => {
  it("a surviving POSIX member authorizes SIGKILL after its group leader exits during grace", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const originalProcesses = os.processes;
    const originalIsGroupAlive = os.isGroupAlive;
    const leaderPid = 999_920;
    const groupPid = 999_921;
    const memberPid = 999_922;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    const tokens = new Map<number, string>([
      [leaderPid, "leader-token"],
      [groupPid, "group-token"],
      [memberPid, "member-token"],
    ]);
    let table = [
      { pid: leaderPid, ppid: 1, pgid: leaderPid },
      { pid: groupPid, ppid: leaderPid, pgid: groupPid },
      { pid: memberPid, ppid: groupPid, pgid: groupPid },
    ];
    let claim: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) => tokens.get(target);
      os.processes = () => table;
      os.isGroupAlive = (pgid) => table.some((proc) => proc.pgid === pgid);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        if (signal === "SIGTERM" && (pgid === leaderPid || pgid === groupPid)) {
          tokens.delete(pgid);
          table = table.filter((proc) => proc.pid !== pgid);
        } else if (pgid === groupPid && signal === "SIGKILL") {
          tokens.delete(memberPid);
          table = [];
        }
      };
      claim = registerChildGroup(leaderPid);
      await terminateAllChildGroups(10);
      expect(signals).toEqual([
        { pgid: leaderPid, signal: "SIGTERM" },
        { pgid: groupPid, signal: "SIGTERM" },
        { pgid: groupPid, signal: "SIGKILL" },
      ]);
      expect(table).toEqual([]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      os.processes = originalProcesses;
      os.isGroupAlive = originalIsGroupAlive;
      unregisterChildGroup(claim);
    }
  });
});

/** Shutdown reaps a runProcess child registered without signal or timeout. */
function noSignalTimeoutReapCase(): void {
  it("shutdown reaps a runProcess child registered without signal or timeout", async () => {
    const dir = makeTmp("shutdown-no-signal-timeout-");
    let childPid: number | undefined;
    let running: Promise<unknown> | undefined;
    try {
      running = runProcess({
        cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: dir,
        onSpawn: (pid) => {
          childPid = pid;
        },
      });
      await Bun.sleep(100);
      if (childPid === undefined) throw new Error("child pid missing");
      const pid = childPid;
      await terminateAllChildGroups(50);
      await running;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // Already gone.
        }
        await waitDead([childPid]);
      }
      await removeDir(dir);
    }
  }, 20_000);
}
