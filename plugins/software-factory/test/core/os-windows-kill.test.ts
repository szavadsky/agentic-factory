import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { waitForPids } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";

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
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, OS_WINDOWS_KILL_PID_FILE: pidFile },
      });
      try {
        const pids = await waitForPids(pidFile);
        expect(pids[0]).toBe(child.pid);
        expect(pids).toHaveLength(2);
        const os = hostOs();
        os.killGroup(pids[0]!, "SIGTERM");
        // No polling: the forceful tree kill is done when it returns.
        expect(pids.map((pid) => os.isProcessAlive(pid))).toEqual([
          false,
          false,
        ]);
      } finally {
        if (child.pid) hostOs().killGroup(child.pid, "SIGKILL");
      }
    },
    60_000 + SPAWN_ALLOWANCE_MS,
  );
});
