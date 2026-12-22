import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { currentLaunchId, newSeamId } from "../../src/core/seam-marker.js";
import {
  reapGateProcesses,
  reapSeam,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import type { GateConfig } from "../../src/kernel/types.js";
import { BWRAP, bwrapBase } from "../harness/sandbox-helpers.js";
import {
  seamEnv,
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

describe("seam reap rule — env marker identity", () => {
  it.skipIf(process.platform === "win32")(
    "kills a setsid child that a TERM trap spawns and that leaves the worktree before the timeout reap (QA 00050)",
    async () => {
      const dir = makeTmp("seam-marker-trap-");
      const outside = makeTmp("seam-marker-trap-out-");
      const childFile = path.join(outside, "child.pid");
      let child: number | undefined;
      try {
        // Long enough to outlast the timeout reap on a loaded host; finally kills it.
        const inner = `cd ${quote(outside)}; echo $$ > ${quote(childFile)}; sleep 300`;
        const gate: GateConfig = {
          id: "term-trap-escape",
          command: [
            `trap ${quote(`${DETACH} sh -c ${quote(inner)} </dev/null >/dev/null 2>&1 & sleep 0.5`)} TERM`,
            "while :; do sleep 0.05; done",
          ].join("\n"),
          // Wide enough for sh to install its TERM trap before the timeout fires under load.
          timeoutSec: 2,
        };
        const { res } = await runDeclaredGate(dir, gate);
        expect(res.timedOut).toBe(true);

        child = await waitForPid(childFile);
        expect(await waitDead([child])).toEqual([]);
      } finally {
        killGroupBestEffort(child);
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );

  it.skipIf(process.platform === "win32")(
    "spares an unmarked runProcess helper whose cwd is the same dir across a gate's reap",
    async () => {
      const dir = makeTmp("seam-marker-helper-");
      const helperFile = path.join(dir, "helper.pid");
      const helper = runProcess({
        cmd: `echo $$ > ${quote(helperFile)}; exec sleep 300`,
        cwd: dir,
      });
      let helperPid: number | undefined;
      try {
        helperPid = await waitForPid(helperFile);
        const { res } = await runDeclaredGate(dir, {
          id: "green-beside-helper",
          command: `${DETACH} sh -c 'sleep 10' </dev/null >/dev/null 2>&1 &`,
          timeoutSec: 10,
        });
        expect(res.code).toBe(0);
        expect(hostOs().isProcessAlive(helperPid)).toBe(true);
        await reapGateProcesses(dir);
        expect(hostOs().isProcessAlive(helperPid)).toBe(true);
      } finally {
        killGroupBestEffort(helperPid);
        await helper;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );

  it.skipIf(process.platform === "win32")(
    "reapSeam kills one seam's marked groups outside its cwd and spares another live seam's",
    async () => {
      const dir = makeTmp("seam-marker-one-");
      const outside = makeTmp("seam-marker-one-out-");
      const target = newSeamId();
      const other = newSeamId();
      const mark = (seamId: string) =>
        spawn("sleep", ["300"], {
          cwd: outside,
          detached: true,
          stdio: "ignore",
          env: seamEnv(seamId),
        });
      const targeted = mark(target);
      const spared = mark(other);
      const releaseOther = trackSeamGroup(dir, spared.pid!, other);
      try {
        await waitForCondition(
          () =>
            (hostOs().processes() ?? []).filter(
              (proc) => proc.seam !== undefined && proc.cwd === outside,
            ).length >= 2,
          "markers visible",
        );
        await reapSeam(target);
        expect(await waitDead([targeted.pid!])).toEqual([]);
        expect(hostOs().isProcessAlive(spared.pid!)).toBe(true);
      } finally {
        releaseOther();
        killGroupBestEffort(targeted.pid);
        killGroupBestEffort(spared.pid);
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );

  it("passes the marker through bwrap unchanged", async () => {
    if (!BWRAP) return;
    const dir = makeTmp("seam-marker-bwrap-");
    try {
      const base = bwrapBase(["--bind", dir, dir]);
      const seamId = newSeamId();
      const { stdout } = await runProcess({
        cmd: [
          base.binary,
          ...base.args,
          "--",
          "sh",
          "-c",
          "echo $FACTORY_SEAM",
        ],
        cwd: dir,
        seam: seamId,
      });
      expect(stdout.trim()).toBe(`${currentLaunchId()}:${seamId}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
