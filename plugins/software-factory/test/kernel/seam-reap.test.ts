import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import type { GateConfig } from "../../src/kernel/types.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import {
  cleanupOwned,
  detachedCommand,
  type OwnedProcess,
  ownedState,
  seamWorkerCommand,
  shellNativePidCommand,
  waitDead,
  waitForOwnedPid,
  waitForPid,
  waitOwnedDead,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  DETACH,
  isUnderDir,
  killGroupBestEffort,
  quote,
} from "./seam-reap-helpers.js";

// Spawn-inclusive timers must let the worker prove its live identity first;
// the 120s worker cannot naturally expire within the 60s test budget.
const SETUP_ALLOWANCE_MS = SPAWN_ALLOWANCE_MS + 2_000;
const READY_TIMEOUT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

function expectOwned(target: OwnedProcess): void {
  expect({ target, state: ownedState(target) }).toEqual({
    target,
    state: "owned",
  });
}

describe("seam reap rule", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a backgrounded setsid child after a green gate exits",
    async () => {
      const dir = makeTmp("seam-green-setsid-");
      const childFile = path.join(dir, "child.pid");
      let child: number | undefined;
      try {
        const gate: GateConfig = {
          id: "green-setsid",
          command: `${DETACH} sh -c ${quote(`echo $$ > ${quote(childFile)}; sleep 10`)} &`,
          timeoutSec: 10,
        };
        const { res, check } = await runDeclaredGate(dir, gate);
        expect(res.timedOut).toBe(false);
        expect(res.code).toBe(0);
        expect(check.ok).toBe(true);

        child = await waitForPid(childFile);
        expect(await waitDead([child])).toEqual([]);
        const survivors = (hostOs().processes() ?? []).filter(
          (proc) => proc.pid !== process.pid && isUnderDir(proc.cwd, dir),
        );
        expect(survivors).toEqual([]);
      } finally {
        killGroupBestEffort(child);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("reaps a green gate's setsid child that ignores SIGTERM", async () => {
    const dir = makeTmp("seam-green-term-");
    const childFile = path.join(dir, "child.pid");
    let child: number | undefined;
    try {
      const inner = `trap "" TERM; echo $$ > ${quote(childFile)}; sleep 10`;
      const gate: GateConfig = {
        id: "green-term-ignore",
        command: `${DETACH} sh -c ${quote(inner)} &`,
        timeoutSec: 10,
      };
      const { res, check } = await runDeclaredGate(dir, gate);
      expect(res.code).toBe(0);
      expect(check.ok).toBe(true);

      child = await waitForPid(childFile);
      expect(await waitDead([child])).toEqual([]);
    } finally {
      killGroupBestEffort(child);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("releases before reaping on normal exit so lingering members and setsid descendants are not self-exempted", async () => {
    const dir = makeTmp("seam-normal-order-");
    const memberFile = path.join(dir, "member.json");
    const childFile = path.join(dir, "child.json");
    const releaseFile = path.join(dir, "release");
    let member: OwnedProcess | undefined;
    let child: OwnedProcess | undefined;
    let running: ReturnType<typeof runDeclaredGate> | undefined;
    try {
      const gate: GateConfig = {
        id: "lingering-member",
        command: [
          `${seamWorkerCommand(memberFile)} &`,
          `${detachedCommand(seamWorkerCommand(childFile))} &`,
          `while [ ! -s ${quote(memberFile)} ] || [ ! -s ${quote(childFile)} ]; do sleep 0.02; done`,
          `while [ ! -f ${quote(releaseFile)} ]; do sleep 0.02; done`,
        ].join("\n"),
        timeoutSec: 5 + SETUP_ALLOWANCE_MS / 1000,
      };
      running = runDeclaredGate(dir, gate);
      member = await waitForOwnedPid(memberFile, READY_TIMEOUT_MS);
      child = await waitForOwnedPid(childFile, READY_TIMEOUT_MS);
      expectOwned(member);
      expectOwned(child);
      fs.writeFileSync(releaseFile, "");
      const { res, check } = await running;
      running = undefined;
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(check.ok).toBe(true);
      expect(await waitOwnedDead([member, child])).toEqual([]);
    } finally {
      fs.writeFileSync(releaseFile, "");
      await running?.catch(() => undefined);
      cleanupOwned([member, child]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("kills a timed-out gate's whole tree including re-grouped descendants outside the worktree", async () => {
    const dir = makeTmp("seam-timeout-tree-");
    const outside = makeTmp("seam-timeout-outside-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(outside, "child.json");
    let leader: OwnedProcess | undefined;
    let child: OwnedProcess | undefined;
    let running: ReturnType<typeof runDeclaredGate> | undefined;
    try {
      const timeoutSec = 0.2 + SETUP_ALLOWANCE_MS / 1000;
      const gate: GateConfig = {
        id: "timeout-tree",
        command: [
          `trap "" TERM`,
          shellNativePidCommand(leaderFile),
          `${detachedCommand(seamWorkerCommand(childFile, outside))} &`,
          `while [ ! -s ${quote(childFile)} ]; do sleep 0.02; done`,
          "wait",
        ].join("\n"),
        timeoutSec,
      };
      const started = Date.now();
      running = runDeclaredGate(dir, gate);
      leader = await waitForOwnedPid(leaderFile, READY_TIMEOUT_MS);
      child = await waitForOwnedPid(childFile, READY_TIMEOUT_MS);
      expectOwned(leader);
      expectOwned(child);
      expect(Date.now() - started).toBeLessThan(timeoutSec * 1000);
      const { res } = await running;
      running = undefined;
      expect(res.timedOut).toBe(true);
      expect(await waitOwnedDead([leader, child])).toEqual([]);
    } finally {
      cleanupOwned([leader, child]);
      await running?.catch(() => undefined);
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "kills an aborted gate's whole tree including re-grouped descendants",
    async () => {
      const dir = makeTmp("seam-abort-tree-");
      const outside = makeTmp("seam-abort-outside-");
      const leaderFile = path.join(dir, "leader.pid");
      const childFile = path.join(dir, "child.pid");
      let leader: number | undefined;
      let child: number | undefined;
      let running: ReturnType<typeof runDeclaredGate> | undefined;
      try {
        const inner = `cd ${quote(outside)}; echo $$ > ${quote(childFile)}; sleep 10`;
        const abort = new AbortController();
        running = runDeclaredGate(
          dir,
          {
            id: "abort-tree",
            command: [
              `trap "" TERM`,
              `echo $$ > ${quote(leaderFile)}`,
              `${DETACH} sh -c ${quote(inner)} &`,
              "wait",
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
    30_000,
  );
});
