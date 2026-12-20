import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { terminateAllChildGroups } from "../../src/core/shutdown.js";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import {
  DEATH_WAIT_MS,
  TEST_TIMEOUT_MS,
} from "./proc-windows-abort-helpers.js";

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
      try {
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
        // No single sample: a runProcess abort may resolve on its stream
        // grace (100 ms) before the terminated child's exit is observed on
        // a loaded host. Poll for death; a kill that never landed still
        // fails here by surviving the whole wait.
        expect(await waitDead(pids, DEATH_WAIT_MS)).toEqual([]);
      } finally {
        const pid = pids[0];
        if (pid && hostOs().isProcessAlive(pid)) {
          hostOs().killGroup(pid, "SIGKILL");
          await waitDead([pid], DEATH_WAIT_MS);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("runProcess unverified termination recovery (real host)", () => {
  it.skipIf(process.platform === "win32")(
    "an unverified abort retains the shutdown claim so recovery can still kill the child",
    async () => {
      // Windows SIGTERM is a forceful native tree kill, which a TERM-ignoring
      // child cannot survive; the fake-table cases cover its refusal path.
      // The claim retained at return is what lets shutdown recovery kill
      // the survivor here, ahead of the 500 ms late SIGKILL.
      const dir = makeTmp("proc-unverified-retained-");
      const ready = path.join(dir, "ready");
      const controller = new AbortController();
      let pid = 0;
      const pending = runProcess({
        cmd: [
          process.execPath,
          "-e",
          "process.on('SIGTERM', () => {}); " +
            "require('node:fs').writeFileSync(" +
            JSON.stringify(ready) +
            ", 'ready'); " +
            "setInterval(() => {}, 1000);",
        ],
        cwd: process.cwd(),
        signal: controller.signal,
        onSpawn: (spawned) => {
          pid = spawned;
        },
      });
      try {
        await waitForCondition(
          () => fs.existsSync(ready),
          "TERM-ignoring child ready",
        );
        controller.abort();
        const res = await pending;
        expect(res.aborted).toBe(true);
        expect(res.cleanupUnresolved).toContain("had not exited");
        expect(res.cleanupUnresolved).toContain(String(pid));
        expect(hostOs().isProcessAlive(pid)).toBe(true);
        await terminateAllChildGroups(0);
        expect(await waitDead([pid], 250)).toEqual([]);
      } finally {
        if (pid > 0) hostOs().killGroup(pid, "SIGKILL");
        removeTree(dir);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
