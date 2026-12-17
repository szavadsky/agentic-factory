import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  reapGateProcesses,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import type { GateConfig } from "../../src/kernel/types.js";
import {
  seamEnv,
  spawnLiveSeam,
  waitDead,
  waitForCondition,
  waitForPid,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

describe("seam reap at removal", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a green gate's TERM-trap-spawned setsid child at seam end",
    async () => {
      const dir = makeTmp("seam-trap-spawn-");
      const trapperFile = path.join(dir, "trapper.pid");
      const childFile = path.join(dir, "child.pid");
      fs.writeFileSync(
        path.join(dir, "spawn.sh"),
        [
          `${DETACH} sh -c ${quote(`trap "" TERM; sleep 10`)} &`,
          "echo $! > child.pid",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(dir, "trapper.sh"),
        [
          "trap 'sh spawn.sh; exit 0' TERM",
          "echo $$ > trapper.pid",
          "while true; do sleep 1; done",
        ].join("\n"),
      );
      let trapper: number | undefined;
      let child: number | undefined;
      try {
        const gate: GateConfig = {
          id: "green-term-trap-spawn",
          command: `${DETACH} sh trapper.sh </dev/null >/dev/null 2>&1 & while [ ! -s trapper.pid ]; do sleep 0.01; done`,
          timeoutSec: 10,
        };
        const { res } = await runDeclaredGate(dir, gate);
        expect(res.timedOut).toBe(false);
        expect(res.code).toBe(0);

        trapper = await waitForPid(trapperFile);
        child = await waitForPid(childFile);
        expect(await waitDead([trapper, child])).toEqual([]);
      } finally {
        killGroupBestEffort(trapper);
        killGroupBestEffort(child);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reapGateProcesses takes no stray sweep when no seam is tracked under the dir",
    async () => {
      const dir = makeTmp("seam-untracked-");
      const cp = spawn("sleep", ["10"], {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        env: seamEnv(newSeamId()),
      });
      try {
        await waitForCondition(
          () =>
            (hostOs().processes() ?? []).some(
              (proc) => proc.pid === cp.pid && proc.seam !== undefined,
            ),
          "untracked seam visible",
        );
        await reapGateProcesses(dir);
        expect(hostOs().isProcessAlive(cp.pid!)).toBe(true);
      } finally {
        killGroupBestEffort(cp.pid);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reapGateProcesses still kills a tracked seam under the dir and spares other live tracked seams",
    async () => {
      const dir = makeTmp("seam-reap-tracked-");
      const otherDir = makeTmp("seam-reap-other-");
      const descendantFile = path.join(dir, "descendant.pid");
      const seamId = newSeamId();
      const inner = `${DETACH} sh -c ${quote(`echo $$ > ${quote(descendantFile)}; sleep 10`)} & wait`;
      const seam = spawn("sh", ["-c", inner], {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        env: seamEnv(seamId),
      });
      const leader = seam.pid!;
      const release = trackSeamGroup(dir, leader, seamId);
      const other = spawnLiveSeam(otherDir);
      let descendant: number | undefined;
      try {
        descendant = await waitForPid(descendantFile);
        await reapGateProcesses(dir);
        expect(await waitDead([leader, descendant])).toEqual([]);
        expect(hostOs().isProcessAlive(other.pid)).toBe(true);
      } finally {
        release();
        other.release();
        killGroupBestEffort(leader);
        killGroupBestEffort(descendant);
        killGroupBestEffort(other.pid);
        fs.rmSync(otherDir, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
