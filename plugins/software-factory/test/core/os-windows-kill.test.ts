import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { readPids, waitDead, waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";

/** Pid wait plus the taskkill spawn bound (30 s, windows.ts) and the death poll, with margin: the bun timeout must not fire mid-assertion after a legitimate slow spawn. */
const PID_WAIT_MS = 30_000 + SPAWN_ALLOWANCE_MS * 6;
/** First death poll after SIGTERM: a taskkill that landed shows death well inside it; one that silently timed out (windows.ts swallows the exec timeout) never does, so the test re-issues the kill once instead of sampling a survivor. */
const DEATH_WAIT_MS = 30_000 + SPAWN_ALLOWANCE_MS;
/** Stacked: pid wait + first death poll + retry taskkill bound (30 s) + second death poll + margin. */
const TEST_TIMEOUT_MS = PID_WAIT_MS * 2 + DEATH_WAIT_MS + 90_000;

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
        // A taskkill whose spawn outlasted its exec bound is swallowed in
        // windows.ts and killed nothing: re-issue once before judging.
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
    TEST_TIMEOUT_MS,
  );
});
