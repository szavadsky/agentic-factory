import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { turnWithTimeout } from "../../src/kernel/agent/turn-timeout.js";
import { readPids } from "../helpers/process.js";
import { STUB_HANG, writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

describe("turn seam reap on wall timeout (Windows acpx stub)", () => {
  it.skipIf(process.platform !== "win32")(
    "leaves no stub process alive when turnWithTimeout returns at abortMs 5000",
    async () => {
      const root = makeTmp("turn-seam-timeout-windows-");
      const binDir = path.join(root, "bin");
      const cwd = path.join(root, "wt");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const pidFile = path.join(root, "stub-pids.txt");
      const script = [
        `import fs from "node:fs";`,
        `import { spawn } from "node:child_process";`,
        `const args = process.argv.slice(2);`,
        `if (args.includes("-f")) {`,
        `  const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });`,
        `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n" + String(g.pid));`,
        `  ${STUB_HANG}`,
        `}`,
        `process.exit(0);`,
      ].join("\n");
      const binary = writeStubExecutable(binDir, "acpx-stub", script);
      const acpx: AcpxConfig = {
        agent: "agent-c acp",
        raw: true,
        effort: { configId: "effort" },
        usage: { cache: true },
      };
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-c",
        binary,
        sessionDir: path.join(root, "sessions"),
        acpx,
      });
      try {
        const result = await turnWithTimeout(harness, {
          model: { id: "agent-c/fake-model" },
          cwd,
          prompt: "x",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5000 },
        });
        expect(result.stop).toEqual({
          kind: "infra",
          cause: "timeout",
          details: "abort timeout 5000ms exceeded",
        });
        const pids = readPids(pidFile);
        expect(pids).toHaveLength(2);
        // No polling: nothing of the prompt tree may outlive the wall return.
        expect(pids.map((pid) => hostOs().isProcessAlive(pid))).toEqual([
          false,
          false,
        ]);
        // The stub exe is removable at once: no live process holds it.
        removeFileSync(path.join(binDir, "acpx-stub.exe"));
      } finally {
        for (const pid of readPids(pidFile)) {
          hostOs().killGroup(pid, "SIGKILL");
        }
        removeTreeSync(root);
      }
    },
  );
});
