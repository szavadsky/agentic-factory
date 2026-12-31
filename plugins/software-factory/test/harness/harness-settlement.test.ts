import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment, OsProcess } from "../../src/core/os/types.js";
import { newSeamId, seamMarker } from "../../src/core/seam-marker.js";
import { endSeam, trackSeamGroup } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import { AcpxSeam } from "../../src/harness/acpx/turn/seam.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { killPids, waitForPid } from "../helpers/process.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";

/** A child that ignores every signal it can and never exits on its own. */
const STUBBORN = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
process.stdin.resume();
process.stdin.on("data", () => {});
fs.writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

function runtimeFor(dir: string): AcpxRuntime {
  return {
    id: "acpx-settle",
    command: { binary: process.execPath, prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

describe("harness settlement", () => {
  it("settles an abort whose leader survived its kill bound", async () => {
    const dir = makeTmp("acpx-abort-settle-");
    const script = path.join(dir, "stubborn.js");
    const pidFile = path.join(dir, "leader.pid");
    fs.writeFileSync(script, STUBBORN);
    const runtime = runtimeFor(dir);
    const seam = new AcpxSeam(dir);
    const os = hostOs();
    // The kill bound is the only thing that can end this run; a failed kill is
    // exactly the state a settlement must still leave decided, not hung.
    const kill = spyOn(os, "killGroup").mockImplementation(() => {});
    let pid = 0;
    try {
      const pending = runPromptProcess({
        runtime,
        config: runtime.acpx,
        args: [script, pidFile],
        cwd: dir,
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 300 },
        parser: new AcpxTranscriptParser(),
        seam,
      });
      pid = await waitForPid(pidFile);
      const started = Date.now();
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("abort");
      // The run ends on its settlement, not on an exit the kill could not force.
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      kill.mockRestore();
      if (pid > 0) {
        killPids([pid]);
        hostOs().killGroup(pid, "SIGKILL");
      }
      await seam.end();
      disposeTree(dir);
    }
  });

  it("carries a missing binary's spawn failure in result stderr", async () => {
    const dir = makeTmp("acpx-missing-binary-");
    const runtime: AcpxRuntime = {
      id: "acpx-missing-binary",
      command: { binary: path.join(dir, "missing-harness-binary"), prefix: [] },
      acpx: { agent: "test", env: {} },
      retention: "short",
      sessionDir: dir,
      activePids: new Map(),
    };
    try {
      const result = await runPromptProcess({
        runtime,
        config: runtime.acpx,
        args: [],
        cwd: dir,
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5000 },
        parser: new AcpxTranscriptParser(),
      });
      expect(result.code).toBeNull();
      expect(result.stderr).toContain("ENOENT");
      const matchingLines = result.stderr
        .split(/\r?\n/)
        .filter((line) => line.includes("missing-harness-binary"));
      expect(matchingLines).toHaveLength(1);
    } finally {
      disposeTree(dir);
    }
  });

  it("does not signal a prompt child whose live identity no longer matches", async () => {
    const dir = makeTmp("acpx-identity-");
    const script = path.join(dir, "wait.js");
    const pidFile = path.join(dir, "leader.pid");
    fs.writeFileSync(
      script,
      `const fs = require("node:fs");
fs.writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const runtime = runtimeFor(dir);
    const seam = new AcpxSeam(dir);
    const os = hostOs();
    const realStart = os.processStartTime.bind(os);
    let current = "leader";
    const startTime = spyOn(os, "processStartTime").mockImplementation(
      (target) => (target > 0 ? current : realStart(target)),
    );
    const kill = spyOn(os, "killGroup").mockImplementation(() => {});
    const controller = new AbortController();
    let pid = 0;
    try {
      const pending = runPromptProcess({
        runtime,
        config: runtime.acpx,
        args: [script, pidFile],
        cwd: dir,
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        parser: new AcpxTranscriptParser(),
        signal: controller.signal,
        seam,
      });
      pid = await waitForPid(pidFile);
      current = "reuser";
      controller.abort();
      const result = await pending;
      expect(result.aborted).toBe(true);
      expect(kill.mock.calls.filter(([pgid]) => pgid === pid)).toEqual([]);
      // No live-handle fallback: a mismatched numeric pid is left alone.
      expect(os.isProcessAlive(pid)).toBe(true);
    } finally {
      startTime.mockRestore();
      kill.mockRestore();
      if (pid > 0) {
        killPids([pid]);
        os.killGroup(pid, "SIGKILL");
      }
      await seam.end();
      disposeTree(dir);
    }
  });

  it.skipIf(process.platform !== "win32")(
    "settles an owned seam's job when its first launch fails",
    async () => {
      const dir = makeTmp("acpx-owned-seam-");
      const calls: string[] = [];
      const job: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          calls.push("terminate");
        },
        release: () => {},
        close: () => {
          calls.push("close");
        },
      };
      const createJob = spyOn(hostOs(), "createJobContainment").mockReturnValue(
        job,
      );
      const runtime = runtimeFor(dir);
      try {
        const result = await runPromptProcess({
          runtime,
          config: runtime.acpx,
          args: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          cwd: dir,
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
          parser: new AcpxTranscriptParser(),
        });
        expect(result.code).toBeNull();
        expect(result.stderr).toContain("enroll boom");
        expect(calls).toEqual(["terminate", "close"]);
      } finally {
        createJob.mockRestore();
        disposeTree(dir);
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "logs an owned seam's cleanup failure and keeps the failed launch's result",
    async () => {
      const dir = makeTmp("acpx-owned-seam-fail-");
      const warned = spyOn(logger, "warn").mockImplementation(() => {});
      const calls: string[] = [];
      const job: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          calls.push("terminate");
        },
        release: () => {},
        close: () => {
          calls.push("close");
          throw new Error("close boom");
        },
      };
      const createJob = spyOn(hostOs(), "createJobContainment").mockReturnValue(
        job,
      );
      const runtime = runtimeFor(dir);
      try {
        const result = await runPromptProcess({
          runtime,
          config: runtime.acpx,
          args: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          cwd: dir,
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
          parser: new AcpxTranscriptParser(),
        });
        expect(result.code).toBeNull();
        expect(result.stderr).toContain("enroll boom");
        expect(warned.mock.calls.flat().join("\n")).toContain("close boom");
        expect(calls).toEqual(["terminate", "close"]);
      } finally {
        warned.mockRestore();
        createJob.mockRestore();
        disposeTree(dir);
      }
    },
  );

  it("settles a seam clean when its last live anchor exits before its token is re-read", async () => {
    const dir = makeTmp("seam-token-race-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 900, seamId);
    let table: OsProcess[] = [
      { pid: 900, ppid: 1, pgid: 900, seam: seamMarker(seamId) },
    ];
    const processes = spyOn(hostOs(), "processes").mockImplementation(
      () => table,
    );
    let tokenReads = 0;
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => {
        if (pid !== 900) return undefined;
        tokenReads += 1;
        if (tokenReads === 1) return "gone-start";
        // The process exits between the fresh table read that still lists it
        // and the start-token read that would prove its identity.
        table = [];
        return undefined;
      },
    );
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    try {
      await endSeam({
        seamId,
        pid: undefined,
        roots: [],
        abnormal: false,
        release,
      });
      expect(killGroup.mock.calls).toEqual([]);
      expect(tokenReads).toBeGreaterThanOrEqual(2);
    } finally {
      startTime.mockRestore();
      processes.mockRestore();
      killGroup.mockRestore();
    }
  });
});
