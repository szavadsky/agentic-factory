import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { waitForPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import {
  maySignalGroup,
  registerChildGroup,
  terminateAllChildGroups,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";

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
    let firstSignal = true;
    os.processStartTime = (target) =>
      target === pid
        ? firstSignal
          ? "leader"
          : "reuser"
        : originalStartTime(target);
    registerChildGroup(pid);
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
      unregisterChildGroup(pid);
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
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      registerChildGroup(pid);
      current = "reuser";
      registerChildGroup(pid);
      unregisterChildGroup(pid, "leader");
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
      unregisterChildGroup(pid);
    }
  });

  it("a claim re-registered during the grace is not retired by the stale snapshot", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_906;
    let current = "leader";
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let reRegistered = false;
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      registerChildGroup(pid);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        if (pgid === pid && signal === "SIGTERM" && !reRegistered) {
          current = "reuser";
          registerChildGroup(pid);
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
      unregisterChildGroup(pid);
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
});
