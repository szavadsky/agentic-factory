import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  reapGateProcesses,
  reapSeamStrays,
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
import {
  DETACH,
  hasAncestor,
  isUnderDir,
  killGroupBestEffort,
} from "./seam-reap-helpers.js";

describe("seam reap rule — non-trapping leaders and concurrency", () => {
  it("kills a timed-out non-trapping gate's re-grouped descendant outside the worktree", async () => {
    const dir = makeTmp("seam-timeout-notrap-");
    const outside = makeTmp("seam-timeout-notrap-out-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(dir, "child.pid");
    let leader: number | undefined;
    let child: number | undefined;
    try {
      const inner = `cd ${shellQuote(outside)}; echo $$ > ${shellQuote(childFile)}; sleep 10`;
      const gate: GateConfig = {
        id: "timeout-notrap",
        command: [
          `echo $$ > ${shellQuote(leaderFile)}`,
          `${DETACH} sh -c ${shellQuote(inner)} &`,
          "sleep 10",
        ].join("\n"),
        timeoutSec: 0.5,
      };
      const { res } = await runDeclaredGate(dir, gate);
      expect(res.timedOut).toBe(true);

      leader = await waitForPid(leaderFile);
      child = await waitForPid(childFile);
      expect(await waitDead([leader, child])).toEqual([]);
    } finally {
      killGroupBestEffort(leader);
      killGroupBestEffort(child);
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "kills an aborted non-trapping gate's re-grouped descendant outside the worktree",
    async () => {
      const dir = makeTmp("seam-abort-notrap-");
      const outside = makeTmp("seam-abort-notrap-out-");
      const leaderFile = path.join(dir, "leader.pid");
      const childFile = path.join(dir, "child.pid");
      let leader: number | undefined;
      let child: number | undefined;
      let running: ReturnType<typeof runDeclaredGate> | undefined;
      try {
        const inner = `cd ${shellQuote(outside)}; echo $$ > ${shellQuote(childFile)}; sleep 10`;
        const abort = new AbortController();
        running = runDeclaredGate(
          dir,
          {
            id: "abort-notrap",
            command: [
              `echo $$ > ${shellQuote(leaderFile)}`,
              `${DETACH} sh -c ${shellQuote(inner)} &`,
              "sleep 10",
            ].join("\n"),
            timeoutSec: 10,
          },
          undefined,
          abort.signal,
        );

        leader = await waitForPid(leaderFile);
        child = await waitForPid(childFile);
        abort.abort();
        const { res } = await running;
        expect(res.aborted).toBe(true);
        expect(await waitDead([leader, child])).toEqual([]);
      } finally {
        killGroupBestEffort(leader);
        killGroupBestEffort(child);
        await running?.catch(() => undefined);
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills a cancelled non-trapping gate's re-grouped descendant outside the worktree",
    async () => {
      const dir = makeTmp("seam-cancel-notrap-");
      const outside = makeTmp("seam-cancel-notrap-out-");
      const leaderFile = path.join(dir, "leader.pid");
      const childFile = path.join(dir, "child.pid");
      const gatesPath = path.resolve(
        import.meta.dir,
        "../../src/kernel/gates.ts",
      );
      const shutdownPath = path.resolve(
        import.meta.dir,
        "../../src/core/shutdown.ts",
      );
      const code = `
import fs from "node:fs";
import { runDeclaredGate } from ${JSON.stringify(gatesPath)};
import { terminateAllChildGroups } from ${JSON.stringify(shutdownPath)};
const [cwd, command, childFile] = process.argv.slice(1);
const running = runDeclaredGate(cwd, { id: "cancel", command, timeoutSec: 10 });
for (let i = 0; i < 500 && !fs.existsSync(childFile); i++) await Bun.sleep(10);
await terminateAllChildGroups(100);
const { res } = await running;
process.exit(res.signal === "SIGTERM" ? 0 : 2);
`;
      let leader: number | undefined;
      let child: number | undefined;
      try {
        const inner = `cd ${shellQuote(outside)}; echo $$ > ${shellQuote(childFile)}; sleep 10`;
        const command = [
          `echo $$ > ${shellQuote(leaderFile)}`,
          `${DETACH} sh -c ${shellQuote(inner)} &`,
          "sleep 10",
        ].join("\n");
        const exitCode = await new Promise<number>((resolve, reject) => {
          const cp = spawn("bun", ["-e", code, dir, command, childFile], {
            stdio: "inherit",
          });
          cp.on("error", reject);
          cp.on("exit", (status) => resolve(status ?? 1));
        });
        expect(exitCode).toBe(0);
        leader = await waitForPid(leaderFile);
        child = await waitForPid(childFile);
        expect(await waitDead([leader, child])).toEqual([]);
      } finally {
        killGroupBestEffort(leader);
        killGroupBestEffort(child);
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "spares a concurrent live tracked group and its setsid descendants across green and timed-out gates",
    async () => {
      const dir = makeTmp("seam-concurrent-live-");
      const detachedFile = path.join(dir, "live-detached.pid");
      const grandchildFile = path.join(dir, "live-grandchild.pid");
      const greenStrayFile = path.join(dir, "green-stray.pid");
      const timedStrayFile = path.join(dir, "timed-stray.pid");

      // The live group outlasts both gates on a loaded host; reap and finally end it.
      const liveInner = `echo $$ > ${shellQuote(detachedFile)}; sleep 300 & echo $! > ${shellQuote(grandchildFile)}; wait`;
      const liveSeamId = newSeamId();
      const liveSeam = spawn(
        "sh",
        ["-c", `${DETACH} sh -c ${shellQuote(liveInner)} & wait`],
        { cwd: dir, detached: true, stdio: "ignore", env: seamEnv(liveSeamId) },
      );
      const livePid = liveSeam.pid!;
      const release = trackSeamGroup(dir, livePid, liveSeamId);

      let detachedPid: number | undefined;
      let grandchildPid: number | undefined;
      let greenStray: number | undefined;
      let timedStray: number | undefined;
      try {
        detachedPid = await waitForPid(detachedFile);
        grandchildPid = await waitForPid(grandchildFile);

        const green = await runDeclaredGate(dir, {
          id: "green-with-stray",
          command: `${DETACH} sh -c ${shellQuote(`echo $$ > ${shellQuote(greenStrayFile)}; sleep 10`)} &`,
          timeoutSec: 10,
        });
        expect(green.res.code).toBe(0);
        greenStray = await waitForPid(greenStrayFile);
        expect(await waitDead([greenStray])).toEqual([]);

        const timed = await runDeclaredGate(dir, {
          id: "timed-with-stray",
          command: `${DETACH} sh -c ${shellQuote(`echo $$ > ${shellQuote(timedStrayFile)}; sleep 10`)} & wait`,
          timeoutSec: 0.2,
        });
        expect(timed.res.timedOut).toBe(true);
        timedStray = await waitForPid(timedStrayFile);
        expect(await waitDead([timedStray])).toEqual([]);

        expect(hostOs().isProcessAlive(livePid)).toBe(true);
        expect(hostOs().isProcessAlive(detachedPid)).toBe(true);
        expect(hostOs().isProcessAlive(grandchildPid)).toBe(true);

        release();
        await reapSeamStrays();
        expect(await waitDead([livePid, detachedPid, grandchildPid])).toEqual(
          [],
        );
      } finally {
        release();
        killGroupBestEffort(livePid);
        killGroupBestEffort(detachedPid);
        killGroupBestEffort(greenStray);
        killGroupBestEffort(timedStray);
        await reapGateProcesses(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!BWRAP)(
    "spares a concurrent live tracked bwrap seam and its inner setsid descendant",
    async () => {
      const dir = makeTmp("seam-bwrap-live-");
      const readyFile = path.join(dir, "bwrap-setsid.ready");
      const gateStrayFile = path.join(dir, "gate-stray.pid");
      const base = bwrapBase(["--bind", dir, dir]);
      const script = `${DETACH} sh -c ${shellQuote(`touch ${shellQuote(readyFile)}; sleep 300`)} & wait`;
      const bwrapSeamId = newSeamId();
      const cp = spawn(base.binary, [...base.args, "--", "sh", "-c", script], {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        env: seamEnv(bwrapSeamId),
      });
      const bwrapPid = cp.pid!;
      const release = trackSeamGroup(dir, bwrapPid, bwrapSeamId);
      let setsidPgid: number | undefined;
      let gateStray: number | undefined;

      try {
        await waitForCondition(
          () => fs.existsSync(readyFile),
          "bwrap setsid ready",
        );
        const table = hostOs().processes() ?? [];
        const byPid = new Map(table.map((proc) => [proc.pid, proc]));
        const setsidMember = table.find(
          (proc) =>
            proc.pgid !== bwrapPid &&
            proc.pgid > 1 &&
            isUnderDir(proc.cwd, dir) &&
            hasAncestor(proc, bwrapPid, byPid),
        );
        expect(setsidMember).toBeDefined();
        setsidPgid = setsidMember!.pgid;

        const { res, check } = await runDeclaredGate(dir, {
          id: "green-beside-bwrap",
          command: `${DETACH} sh -c ${shellQuote(`echo $$ > ${shellQuote(gateStrayFile)}; sleep 10`)} &`,
          timeoutSec: 10,
        });
        expect(res.code).toBe(0);
        expect(check.ok).toBe(true);
        gateStray = await waitForPid(gateStrayFile);
        expect(await waitDead([gateStray])).toEqual([]);

        expect(hostOs().isGroupAlive(bwrapPid)).toBe(true);
        expect(hostOs().isGroupAlive(setsidPgid)).toBe(true);
      } finally {
        release();
        killGroupBestEffort(bwrapPid);
        killGroupBestEffort(setsidPgid);
        killGroupBestEffort(gateStray);
        await reapGateProcesses(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "never targets the factory's own process group in reapSeamStrays",
    async () => {
      const dir = makeTmp("seam-own-group-");
      const member = spawn("sleep", ["10"], { cwd: dir });
      try {
        expect(hostOs().isProcessAlive(member.pid!)).toBe(true);
        await reapSeamStrays();
        expect(hostOs().isProcessAlive(member.pid!)).toBe(true);
      } finally {
        member.kill("SIGKILL");
        await waitDead([member.pid!]);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
