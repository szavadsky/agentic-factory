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
