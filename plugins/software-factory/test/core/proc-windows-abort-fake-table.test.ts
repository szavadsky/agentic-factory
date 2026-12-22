import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import type { WindowsProcessRow } from "../../src/core/os/types.js";
import { runProcess } from "../../src/core/proc.js";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import {
  DEATH_WAIT_MS,
  fakeWindowsOs,
  sleep,
  T1,
  T2,
  TEST_TIMEOUT_MS,
} from "./proc-windows-abort-helpers.js";

describe("runProcess late kill vs pid reuse (fake Windows table)", () => {
  async function flipCase(opts: {
    childExitMs: number;
    flipAfterAbortMs?: number;
    flipOnDeath?: boolean;
    forwardTerm?: boolean;
    settleMs: number;
  }): Promise<{
    kills: number[];
    pid: number;
    aborted: boolean;
    cleanupUnresolved: string | undefined;
  }> {
    const dir = makeTmp("proc-late-kill-");
    const readyFile = path.join(dir, "ready");
    const goFile = path.join(dir, "go");
    const rows: WindowsProcessRow[] = [];
    const kills: number[] = [];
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
            process.on("SIGTERM", () => process.exit(0));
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
      fakeWindowsOs(rows, kills, undefined, {
        forwardTerm: opts.forwardTerm,
      }),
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
      await waitDead([pid], DEATH_WAIT_MS);
      settled = true;
      return {
        kills,
        pid,
        aborted: res.aborted,
        cleanupUnresolved: res.cleanupUnresolved,
      };
    } finally {
      if (!settled && pid > 0) hostOs().killGroup(pid, "SIGKILL");
      removeTree(dir);
    }
  }

  it(
    "the 500 ms late SIGKILL never targets a pid whose leader exit was observed",
    async () => {
      // The recorded TERM is forwarded as a real SIGTERM, so the child dies
      // on the signal itself (the go-file exit is only a backup), and the
      // token flip on observed death lands ahead of the 500 ms late timer.
      // Removing either guard records a second native tree kill here once the death
      // precedes the timer.
      const { kills, pid, aborted, cleanupUnresolved } = await flipCase({
        childExitMs: 0,
        flipOnDeath: true,
        forwardTerm: true,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      // The leader's observed exit verifies termination: no evidence.
      expect(cleanupUnresolved).toBeUndefined();
      expect(kills).toEqual([pid]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the late SIGKILL is skipped when the live start token no longer matches, before any exit",
    async () => {
      // Child still running at the late timer (500 ms after abort) but its pid
      // reads as a different process (token flipped at 200 ms): reuse ahead of
      // the exit event. Removing the token check records a second native tree kill here.
      const { kills, pid, aborted, cleanupUnresolved } = await flipCase({
        childExitMs: 1300,
        flipAfterAbortMs: 200,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      // At return the child had not exited: surviving-child evidence beside
      // the abort cause, with the replacement-to-be spared (one native tree kill).
      expect(cleanupUnresolved).toContain("termination after abort unverified");
      expect(cleanupUnresolved).toContain("had not exited");
      expect(cleanupUnresolved).toContain(String(pid));
      expect(kills).toEqual([pid]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an observed exit blocks the late SIGKILL even while the token still matches",
    async () => {
      // The recorded TERM is forwarded as a real SIGTERM and the child dies
      // on it at once; the fake table keeps the spawn token after it exits,
      // so only the observed-exit guard (and the dead row leaving the live
      // table) suppresses the late kill.
      const { kills, pid, aborted, cleanupUnresolved } = await flipCase({
        childExitMs: 0,
        forwardTerm: true,
        settleMs: 650,
      });
      expect(aborted).toBe(true);
      expect(cleanupUnresolved).toBeUndefined();
      expect(kills).toEqual([pid]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a signalled first kill followed by an unverified re-check words the evidence as signalled",
    async () => {
      const dir = makeTmp("proc-double-kill-");
      const readyFile = path.join(dir, "ready");
      const rows: WindowsProcessRow[] = [];
      const kills: number[] = [];
      const controller = new AbortController();
      let pid = 0;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const pending = runProcess(
        {
          cmd: [
            process.execPath,
            "-e",
            "require('node:fs').writeFileSync(" +
              JSON.stringify(readyFile) +
              ", 'ready'); setInterval(() => {}, 1000);",
          ],
          cwd: process.cwd(),
          signal: controller.signal,
          timeoutSec: 2,
          onSpawn: (spawned) => {
            pid = spawned;
            rows.push({ pid: spawned, ppid: 1, createTicks: T1 });
            // Anchor the abort to onSpawn: begin() arms the 2 s timeout in
            // the same synchronous step, so spawn and ready-file lag under
            // load cannot eat the window between the abort kill, the
            // timeout kill and the stream grace finish.
            abortTimer = setTimeout(() => controller.abort(), 1950);
          },
          // The first kill that proves identity signals, then the token
          // flips: whichever of abort/timeout kills second is refused.
          onBeforeKill: () => {
            const row = rows[0];
            if (row) row.createTicks = T2;
          },
        },
        fakeWindowsOs(rows, kills),
      );
      try {
        await waitForCondition(
          () => fs.existsSync(readyFile),
          "double-kill child ready",
        );
        // The abort fires from onSpawn shortly before the 2 s timeout, so
        // the second kill lands inside the grace window in either order.
        const res = await pending;
        expect(res.cleanupUnresolved).toMatch(
          /termination after (abort|timeout) unverified/,
        );
        expect(res.cleanupUnresolved).toContain("already sent");
        expect(res.cleanupUnresolved).not.toContain("no group was signalled");
        expect(kills).toEqual([pid]);
      } finally {
        if (pid > 0) hostOs().killGroup(pid, "SIGKILL");
        await waitDead([pid]);
        if (abortTimer) clearTimeout(abortTimer);
        removeTree(dir);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("runProcess unverified identity (fake Windows table)", () => {
  async function abortWithIdentity(row: "mismatched" | "missing"): Promise<{
    kills: number[];
    beforeKill: number[];
    pid: number;
    aborted: boolean;
    cleanupUnresolved: string | undefined;
    cleanup: () => Promise<void>;
  }> {
    const rows: WindowsProcessRow[] = [];
    const kills: number[] = [];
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
          // Record the spawn token before runProcess captures its claim
          // (onSpawn runs first), so "mismatched" really mismatches a
          // captured token instead of merely missing one.
          rows.push({ pid: spawnedPid, ppid: 1, createTicks: T1 });
          resolveSpawned(spawnedPid);
        },
        onBeforeKill: (target) => beforeKill.push(target),
      },
      fakeWindowsOs(rows, kills),
    );
    // Wait for the registered spawn, not a fixed sleep: under load the spawn
    // outlasts a short fixed sleep, and aborting before registration is never wired.
    await spawned;
    if (row === "mismatched") {
      const recorded = rows[0];
      if (recorded) recorded.createTicks = T2;
    } else {
      rows.length = 0;
    }
    controller.abort();
    const res = await pending;
    await sleep(600);
    return {
      kills,
      beforeKill,
      pid,
      aborted: res.aborted,
      cleanupUnresolved: res.cleanupUnresolved,
      cleanup: async () => {
        // A native tree kill that failed to land is swallowed in windows.ts
        // and killed nothing: re-issue until the child is gone.
        for (let attempt = 0; attempt < 3 && pid > 0; attempt++) {
          if (!hostOs().isProcessAlive(pid)) break;
          hostOs().killGroup(pid, "SIGKILL");
          await waitDead([pid], DEATH_WAIT_MS);
        }
      },
    };
  }

  it(
    "a mismatched identity authorizes neither TERM, KILL nor onBeforeKill",
    async () => {
      const { kills, beforeKill, pid, aborted, cleanupUnresolved, cleanup } =
        await abortWithIdentity("mismatched");
      try {
        expect(aborted).toBe(true);
        expect(cleanupUnresolved).toContain(
          "termination after abort unverified",
        );
        expect(cleanupUnresolved).toContain(String(pid));
        expect(cleanupUnresolved).toContain("no group was signalled");
        expect(kills).toEqual([]);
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
      const { kills, beforeKill, pid, aborted, cleanupUnresolved, cleanup } =
        await abortWithIdentity("missing");
      try {
        expect(aborted).toBe(true);
        expect(cleanupUnresolved).toContain(
          "termination after abort unverified",
        );
        expect(cleanupUnresolved).toContain(String(pid));
        expect(cleanupUnresolved).toContain("no group was signalled");
        expect(kills).toEqual([]);
        expect(beforeKill).toEqual([]);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
      } finally {
        await cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a timeout with missing identity returns the timeout cause beside unresolved evidence and signals nothing",
    async () => {
      const rows: WindowsProcessRow[] = [];
      const kills: number[] = [];
      let pid = 0;
      const pending = runProcess(
        {
          cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          cwd: process.cwd(),
          timeoutSec: 1,
          onSpawn: (spawnedPid) => {
            pid = spawnedPid;
          },
        },
        fakeWindowsOs(rows, kills),
      );
      try {
        const res = await pending;
        expect(res.timedOut).toBe(true);
        expect(res.aborted).toBe(false);
        expect(res.cleanupUnresolved).toContain(
          "termination after timeout unverified",
        );
        expect(res.cleanupUnresolved).toContain(String(pid));
        expect(kills).toEqual([]);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
      } finally {
        if (pid > 0) {
          hostOs().killGroup(pid, "SIGKILL");
          await waitDead([pid]);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a non-cancellable run registers its claim with an eager token read",
    async () => {
      const rows: WindowsProcessRow[] = [];
      const kills: number[] = [];
      let reads = 0;
      const res = await runProcess(
        {
          cmd: [process.execPath, "-e", "process.exit(0)"],
          cwd: process.cwd(),
        },
        fakeWindowsOs(rows, kills, () => {
          reads += 1;
        }),
      );
      expect(res.code).toBe(0);
      expect(reads).toBeGreaterThanOrEqual(1);
      expect(kills).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("runProcess single-shot finalization", () => {
  it(
    "runs terminal cleanup once when close and deferred grace finish overlap",
    async () => {
      const controller = new AbortController();
      let removeCount = 0;
      const origRemove = controller.signal.removeEventListener.bind(
        controller.signal,
      );
      controller.signal.removeEventListener = (...args) => {
        removeCount += 1;
        return origRemove(...args);
      };

      let decoderEndCount = 0;
      const origEnd = StringDecoder.prototype.end;
      StringDecoder.prototype.end = function (...args) {
        decoderEndCount += 1;
        return origEnd.apply(this, args);
      };

      let grandchildPid = 0;
      try {
        const res = await runProcess({
          cmd: [
            process.execPath,
            "-e",
            `const { spawn } = require('node:child_process'); ` +
              `const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], ` +
              `{ detached: true, stdio: 'inherit', windowsHide: true }); ` +
              `console.log(g.pid); process.exit(0);`,
          ],
          cwd: process.cwd(),
          signal: controller.signal,
        });
        grandchildPid = Number(res.stdout.trim());
        // Let any queued deferred grace setImmediate run after close.
        await sleep(50);
        expect(res.code).toBe(0);
        expect(removeCount).toBe(1);
        expect(decoderEndCount).toBe(2);
      } finally {
        StringDecoder.prototype.end = origEnd;
        controller.signal.removeEventListener = origRemove;
        if (grandchildPid > 0) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {}
        }
      }
    },
    TEST_TIMEOUT_MS,
  );
});
