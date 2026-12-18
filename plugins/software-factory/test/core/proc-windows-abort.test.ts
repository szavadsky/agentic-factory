import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { hostOs, type Os } from "../../src/core/os/index.js";
import type { WindowsProcessRow } from "../../src/core/os/types.js";
import { windowsOs } from "../../src/core/os/windows.js";
import { runProcess } from "../../src/core/proc.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { errno, primitives } from "./os-test-helpers.js";

/** Process spawn and taskkill under load outlast bun's default test timeout; scale the budget with the host allowance. */
const TEST_TIMEOUT_MS = 60_000 + SPAWN_ALLOWANCE_MS;

describe("runProcess abort immediacy (Windows)", () => {
  it.skipIf(process.platform !== "win32")(
    "an abort resolves with its child already dead",
    async () => {
      const controller = new AbortController();
      const pids: number[] = [];
      let resolveSpawned: (pid: number) => void = () => undefined;
      const spawned = new Promise<number>((resolve) => {
        resolveSpawned = resolve;
      });
      const pending = runProcess({
        cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: process.cwd(),
        signal: controller.signal,
        onSpawn: (pid) => {
          pids.push(pid);
          resolveSpawned(pid);
        },
      });
      // Abort only once the spawn is registered: under load the spawn takes
      // seconds, and an abort fired before registration is never wired.
      await spawned;
      controller.abort();
      const res = await pending;
      expect(res.aborted).toBe(true);
      expect(pids).toHaveLength(1);
      // No polling: the forceful kill is done when the abort resolves.
      expect(hostOs().isProcessAlive(pids[0]!)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});

const FILETIME_UNIX_EPOCH = 116444736000000000n;
const ticksAt = (epochMs: number): bigint =>
  BigInt(epochMs) * 10000n + FILETIME_UNIX_EPOCH;
const T1 = ticksAt(1700000000000);
const T2 = ticksAt(1700000060000);

/** A Windows driver over a test-owned process table; exec records instead of killing. */
function fakeWindowsOs(
  rows: WindowsProcessRow[],
  execs: string[][],
  onRead?: () => void,
): Os {
  const prims = primitives({
    signal: () => {
      throw errno("ESRCH");
    },
    exec: (executable, args) => {
      execs.push([executable, ...args]);
      return "";
    },
  });
  return windowsOs(
    prims,
    () => {
      onRead?.();
      return rows.map((row) => ({ ...row }));
    },
    () => 0,
  );
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("runProcess late kill vs pid reuse (fake Windows table)", () => {
  async function flipCase(opts: {
    childExitMs: number;
    flipAfterAbortMs?: number;
    flipOnDeath?: boolean;
    settleMs: number;
  }): Promise<{ execs: string[][]; pid: number; aborted: boolean }> {
    const dir = makeTmp("proc-late-kill-");
    const readyFile = path.join(dir, "ready");
    const goFile = path.join(dir, "go");
    const rows: WindowsProcessRow[] = [];
    const execs: string[][] = [];
    const controller = new AbortController();
    let pid = 0;
    let settled = false;
    const pending = runProcess(
      {
        cmd: [
          process.execPath,
          "-e",
          `
            const fs = require("node:fs");
            fs.writeFileSync(${JSON.stringify(readyFile)}, "ready");
            const timer = setInterval(() => {
              if (fs.existsSync(${JSON.stringify(goFile)})) {
                clearInterval(timer);
                setTimeout(() => process.exit(0), ${opts.childExitMs});
              }
            }, 5);
          `,
        ],
        cwd: process.cwd(),
        signal: controller.signal,
        onSpawn: (spawned) => {
          pid = spawned;
          rows.push({ pid: spawned, ppid: 1, createTicks: T1 });
        },
      },
      fakeWindowsOs(rows, execs),
    );
    try {
      await waitForCondition(
        () => fs.existsSync(readyFile),
        "fake Windows child ready",
      );
      if (opts.flipAfterAbortMs !== undefined) {
        setTimeout(() => {
          const row = rows[0];
          if (row) row.createTicks = T2;
        }, opts.flipAfterAbortMs);
      }
      if (opts.flipOnDeath) {
        // Flip the token as soon as the death is polled, not on a wall-clock
        // timer the loaded host can reorder against the 500 ms late kill.
        void waitDead([pid]).then(() => {
          const row = rows[0];
          if (row) row.createTicks = T2;
        });
      }
      controller.abort();
      fs.writeFileSync(goFile, "go");
      const res = await pending;
      await sleep(opts.settleMs);
      await waitDead([pid]);
      settled = true;
      return { execs, pid, aborted: res.aborted };
    } finally {
      if (!settled && pid > 0) hostOs().killGroup(pid, "SIGKILL");
      removeTree(dir);
    }
  }

  it(
    "the 500 ms late SIGKILL never targets a pid whose leader exit was observed",
    async () => {
      // The child exits at once on go and the token flips when that death is
      // observed, both ahead of the 500 ms late timer. Removing either guard
      // records a second taskkill here.
      const { execs, pid, aborted } = await flipCase({
        childExitMs: 0,
        flipOnDeath: true,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      expect(execs).toEqual([["taskkill", "/PID", String(pid), "/T", "/F"]]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the late SIGKILL is skipped when the live start token no longer matches, before any exit",
    async () => {
      // Child still running at the late timer (500 ms after abort) but its pid
      // reads as a different process (token flipped at 200 ms): reuse ahead of
      // the exit event. Removing the token check records a second taskkill here.
      const { execs, pid, aborted } = await flipCase({
        childExitMs: 1300,
        flipAfterAbortMs: 200,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      expect(execs).toEqual([["taskkill", "/PID", String(pid), "/T", "/F"]]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an observed exit blocks the late SIGKILL even while the token still matches",
    async () => {
      // The child exits at once on go; the fake table keeps the spawn token
      // after it exits, so only the observed-exit guard can suppress the late kill.
      const { execs, pid, aborted } = await flipCase({
        childExitMs: 0,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      expect(execs).toEqual([["taskkill", "/PID", String(pid), "/T", "/F"]]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("runProcess unverified identity (fake Windows table)", () => {
  async function abortWithIdentity(row: "mismatched" | "missing"): Promise<{
    execs: string[][];
    beforeKill: number[];
    pid: number;
    aborted: boolean;
    cleanup: () => Promise<void>;
  }> {
    const rows: WindowsProcessRow[] = [];
    const execs: string[][] = [];
    const beforeKill: number[] = [];
    const controller = new AbortController();
    let pid = 0;
    let resolveSpawned: (pid: number) => void = () => undefined;
    const spawned = new Promise<number>((resolve) => {
      resolveSpawned = resolve;
    });
    const pending = runProcess(
      {
        cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: process.cwd(),
        signal: controller.signal,
        onSpawn: (spawnedPid) => {
          pid = spawnedPid;
          resolveSpawned(spawnedPid);
        },
        onBeforeKill: (target) => beforeKill.push(target),
      },
      fakeWindowsOs(rows, execs),
    );
    // Wait for the registered spawn, not a fixed sleep: under load the spawn
    // outlasts 100 ms, and aborting before registration is never wired.
    await spawned;
    if (row === "mismatched") {
      rows[0] = { pid, ppid: 1, createTicks: T2 };
    }
    controller.abort();
    const res = await pending;
    await sleep(600);
    return {
      execs,
      beforeKill,
      pid,
      aborted: res.aborted,
      cleanup: async () => {
        if (pid > 0) {
          hostOs().killGroup(pid, "SIGKILL");
          await waitDead([pid]);
        }
      },
    };
  }

  it(
    "a mismatched identity authorizes neither TERM, KILL nor onBeforeKill",
    async () => {
      const { execs, beforeKill, pid, aborted, cleanup } =
        await abortWithIdentity("mismatched");
      try {
        expect(aborted).toBe(true);
        expect(execs).toEqual([]);
        expect(beforeKill).toEqual([]);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
      } finally {
        await cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a missing identity authorizes neither TERM, KILL nor onBeforeKill",
    async () => {
      const { execs, beforeKill, pid, aborted, cleanup } =
        await abortWithIdentity("missing");
      try {
        expect(aborted).toBe(true);
        expect(execs).toEqual([]);
        expect(beforeKill).toEqual([]);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
      } finally {
        await cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a non-cancellable run registers its claim with an eager token read",
    async () => {
      const rows: WindowsProcessRow[] = [];
      const execs: string[][] = [];
      let reads = 0;
      const res = await runProcess(
        {
          cmd: [process.execPath, "-e", "process.exit(0)"],
          cwd: process.cwd(),
        },
        fakeWindowsOs(rows, execs, () => {
          reads += 1;
        }),
      );
      expect(res.code).toBe(0);
      expect(reads).toBeGreaterThanOrEqual(1);
      expect(execs).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
