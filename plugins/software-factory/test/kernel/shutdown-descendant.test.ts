import { describe, expect, it } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import {
  registerChildGroup,
  terminateAllChildGroups,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";
import type { ChildGroupClaim } from "../../src/core/types.js";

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

describe("captured descendant member anchor at shutdown", () => {
  it("a captured descendant group is SIGKILLed through a verified member after its leader exits during grace", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const originalProcesses = os.processes;
    const originalIsGroupAlive = os.isGroupAlive;
    const leaderPid = 999_910;
    const descendantPid = 999_911;
    const memberPid = 999_912;
    const tokens = new Map<number, string>([
      [leaderPid, "1000"],
      [descendantPid, "2000"],
      [memberPid, "3000"],
    ]);
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let table = [
      { pid: leaderPid, ppid: 1, pgid: leaderPid, startedAt: 1_000 },
      {
        pid: descendantPid,
        ppid: leaderPid,
        pgid: descendantPid,
        startedAt: 2_000,
      },
      {
        pid: memberPid,
        ppid: descendantPid,
        pgid: descendantPid,
        startedAt: 3_000,
      },
    ];
    let claim: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) => {
        if (tokens.has(target)) return tokens.get(target);
        if (
          target === leaderPid ||
          target === descendantPid ||
          target === memberPid
        ) {
          return undefined;
        }
        return originalStartTime(target);
      };
      os.processes = () => [...table];
      os.isGroupAlive = (pgid) => table.some((entry) => entry.pgid === pgid);
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
        if (pgid === descendantPid && signal === "SIGTERM") {
          table = table.filter((entry) => entry.pid !== descendantPid);
          tokens.delete(descendantPid);
        }
      };
      claim = registerChildGroup(leaderPid);
      await terminateAllChildGroups(20);
      expect(
        signals
          .filter((call) => call.pgid === descendantPid)
          .map((call) => call.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      os.processes = originalProcesses;
      os.isGroupAlive = originalIsGroupAlive;
      unregisterChildGroup(claim);
    }
  });
});
