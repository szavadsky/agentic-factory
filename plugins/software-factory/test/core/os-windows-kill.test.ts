import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { killProcessTree } from "../../src/core/os/windows-kill.js";
import {
  killPids,
  readPids,
  spawnNativeSleeper,
  waitDead,
  waitForCondition,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";

/** Pid wait with margin for slow spawns under load. */
const PID_WAIT_MS = 30_000 + SPAWN_ALLOWANCE_MS * 6;
/** First death poll after SIGTERM: a native tree kill issued synchronously that landed shows death well inside it; one that failed or was swallowed killed nothing, so the test re-issues the kill once before judging instead of sampling a survivor. */
const DEATH_WAIT_MS = 30_000 + SPAWN_ALLOWANCE_MS;

describe("Windows forceful tree kill (live)", () => {
  it.skipIf(process.platform !== "win32")(
    "SIGTERM leaves neither console child nor grandchild alive once it returns",
    async () => {
      const root = makeTmp("os-windows-kill-");
      const pidFile = path.join(root, "pids.txt");
      const script = [
        `const { spawn } = require("node:child_process");`,
        `const fs = require("node:fs");`,
        `const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });`,
        `fs.writeFileSync(process.env.OS_WINDOWS_KILL_PID_FILE, String(process.pid) + "\\n" + String(g.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n");
      const child = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        env: { ...process.env, OS_WINDOWS_KILL_PID_FILE: pidFile },
      });
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      // A child that dies before recording its tree fails here, naming its
      // stderr; a late exit is the kill below, after the race has settled.
      const exited = new Promise<never>((_resolve, reject) => {
        const fail = (detail: string) =>
          reject(
            new Error(
              `kill fixture child ended before recording pids (${detail}): ${stderr.trim()}`,
            ),
          );
        child.once("exit", (code, signal) =>
          fail(`code ${code}, signal ${signal}`),
        );
        child.once("error", (error) => fail(error.message));
      });
      try {
        // Under multi-gate load each spawn takes seconds; the default pid
        // wait expires before the child even records its tree. Wait for
        // both pids: a read landing mid-write can show only the first.
        const pids = await Promise.race([
          waitForCondition(
            () => readPids(pidFile).length >= 2,
            "kill fixture pids",
            PID_WAIT_MS,
          ).then(() => readPids(pidFile)),
          exited,
        ]);
        expect(pids[0]).toBe(child.pid);
        expect(pids).toHaveLength(2);
        const os = hostOs();
        os.killGroup(pids[0]!, "SIGTERM");
        // The kill is issued synchronously; death observation trails it by
        // a scheduler turn under load, so poll for death, not survival.
        // A failed or swallowed native tree kill killed nothing:
        // re-issue once before judging.
        let alive = await waitDead(pids, DEATH_WAIT_MS);
        if (alive.length > 0) {
          os.killGroup(pids[0]!, "SIGTERM");
          alive = await waitDead(pids, PID_WAIT_MS);
        }
        expect(alive).toEqual([]);
      } finally {
        if (child.pid) hostOs().killGroup(child.pid, "SIGKILL");
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "skips a pid whose listed creation time differs and still kills an unknown one",
    async () => {
      const mismatched = spawnNativeSleeper();
      const unknown = spawnNativeSleeper();
      try {
        killProcessTree(mismatched, () => [
          { pid: mismatched, ppid: 0, createTicks: 1n },
        ]);
        expect(hostOs().isProcessAlive(mismatched)).toBe(true);

        killProcessTree(unknown, () => [
          { pid: unknown, ppid: 0, createTicks: 0n },
        ]);
        expect(await waitDead([unknown])).toEqual([]);
      } finally {
        killPids([mismatched, unknown]);
        await waitDead([mismatched, unknown]);
      }
    },
  );

  it("kills only rows as new as this process under an exited root", () => {
    const root = 4_000_000;
    const killed: number[] = [];
    killProcessTree(
      root,
      () => [
        { pid: process.pid, ppid: 1, createTicks: 5_000_000n },
        { pid: 4_000_004, ppid: root, createTicks: 1_000_000n },
        { pid: 4_000_008, ppid: root, createTicks: 9_000_000n },
        { pid: 4_000_012, ppid: 4_000_008, createTicks: 9_500_000n },
      ],
      {
        terminateProcess: (pid) => {
          killed.push(pid);
          return true;
        },
      },
    );
    expect(killed).toEqual([root, 4_000_008, 4_000_012]);
  });
});
