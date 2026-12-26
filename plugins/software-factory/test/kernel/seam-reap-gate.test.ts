import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { childEnv } from "../../src/core/env.js";
import type {
  JobContainment,
  SpawnedProcess,
} from "../../src/core/os/types.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  JOB_DRAIN_MS,
  spawnSeamProcess,
  terminateSeamJob,
} from "../../src/core/seam-job.js";
import {
  reapGateProcesses,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import type { GateConfig } from "../../src/kernel/types.js";
import {
  seamEnv,
  waitDead,
  waitForCondition,
  waitForPid,
} from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

/** Spawns a shell command under the host's real shell in its own seam. */
function spawnShellSeam(
  cwd: string,
  seamId: string,
  command: string,
): SpawnedProcess {
  const spec = hostOs().shell(command);
  const child = spawnSeamProcess(seamId, {
    executable: spec.executable,
    args: spec.args,
    cwd,
    env: childEnv({ set: spec.env ?? {}, seam: seamId }),
    detached: true,
  });
  if (child.pid === undefined || child.pid <= 0) {
    throw new Error("shell seam did not spawn");
  }
  return child;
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

  it("reapGateProcesses still kills a tracked seam under the dir and spares other live tracked seams", async () => {
    const dir = makeTmp("seam-reap-tracked-");
    const otherDir = makeTmp("seam-reap-other-");
    const descendantFile = path.join(dir, "descendant.pid");
    const seamId = newSeamId();
    const otherSeamId = newSeamId();
    const script = `require("node:fs").writeFileSync("descendant.pid", String(process.pid)); setTimeout(() => {}, 10000)`;
    const inner = [
      `${DETACH} ${quote(process.execPath)} -e ${quote(script)} </dev/null >/dev/null 2>&1 &`,
      `i=0; while [ ! -s descendant.pid ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.05; done`,
      `[ -s descendant.pid ] || exit 99`,
      `sleep 30`,
    ].join("\n");
    const seam = spawnShellSeam(dir, seamId, inner);
    const leader = seam.pid!;
    const release = trackSeamGroup(dir, leader, seamId);
    const otherSeam = spawnShellSeam(otherDir, otherSeamId, "sleep 30");
    const other = otherSeam.pid!;
    const releaseOther = trackSeamGroup(otherDir, other, otherSeamId);
    let descendant: number | undefined;
    try {
      descendant = await waitForPid(descendantFile);
      await reapGateProcesses(dir);
      expect(await waitDead([leader, descendant])).toEqual([]);
      expect(hostOs().isProcessAlive(other)).toBe(true);
    } finally {
      release();
      releaseOther();
      await terminateSeamJob(seamId);
      await terminateSeamJob(otherSeamId);
      killGroupBestEffort(leader);
      killGroupBestEffort(descendant);
      killGroupBestEffort(other);
      removeTree(otherDir);
      removeTree(dir);
    }
  });

  it("reapGateProcesses reports a seam job that does not drain as unresolved", async () => {
    const dir = makeTmp("seam-reap-job-drain-");
    const seamId = newSeamId();
    let closed = false;
    const job: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [4242],
      terminate: () => {},
      release: () => {},
      close: () => {
        closed = true;
      },
    };
    const created = spyOn(hostOs(), "createJobContainment").mockReturnValue(
      job,
    );
    try {
      const child = spawnSeamProcess(seamId, {
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: dir,
        env: process.env,
        detached: true,
      });
      const leader = child.pid ?? 0;
      expect(leader).toBeGreaterThan(0);
      const release = trackSeamGroup(dir, leader, seamId);
      await new Promise<void>((resolve) =>
        child.once("close", () => resolve()),
      );
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        new RegExp(`did not drain within ${JOB_DRAIN_MS} ms`),
      );
      expect(closed).toBe(true);
      expect(hostOs().isProcessAlive(leader)).toBe(false);
      release();
    } finally {
      created.mockRestore();
      await reapGateProcesses(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
