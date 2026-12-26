import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment } from "../../src/core/os/types.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import { AcpxSeam } from "../../src/harness/acpx/turn/seam.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { killPids, waitForPid } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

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
      const pending = runPromptProcess(
        runtime,
        runtime.acpx,
        [script, pidFile],
        dir,
        { responseMs: 0, noProgressMs: 0, abortMs: 300 },
        new AcpxTranscriptParser(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        seam,
      );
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
      removeTree(dir);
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
      const result = await runPromptProcess(
        runtime,
        runtime.acpx,
        [],
        dir,
        { responseMs: 0, noProgressMs: 0, abortMs: 5000 },
        new AcpxTranscriptParser(),
        undefined,
        undefined,
        undefined,
      );
      expect(result.code).toBeNull();
      expect(result.stderr).toContain("ENOENT");
      const matchingLines = result.stderr
        .split(/\r?\n/)
        .filter((line) => line.includes("missing-harness-binary"));
      expect(matchingLines).toHaveLength(1);
    } finally {
      removeTree(dir);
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
      const pending = runPromptProcess(
        runtime,
        runtime.acpx,
        [script, pidFile],
        dir,
        { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        new AcpxTranscriptParser(),
        undefined,
        controller.signal,
        undefined,
        undefined,
        undefined,
        undefined,
        seam,
      );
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
      removeTree(dir);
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
        const result = await runPromptProcess(
          runtime,
          runtime.acpx,
          [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          dir,
          { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
          new AcpxTranscriptParser(),
          undefined,
        );
        expect(result.code).toBeNull();
        expect(result.stderr).toContain("enroll boom");
        expect(result.settlementError).toBeUndefined();
        expect(calls).toEqual(["terminate", "close"]);
      } finally {
        createJob.mockRestore();
        removeTree(dir);
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "surfaces an owned seam's cleanup failure beside a failed launch",
    async () => {
      const dir = makeTmp("acpx-owned-seam-fail-");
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
        const result = await runPromptProcess(
          runtime,
          runtime.acpx,
          [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          dir,
          { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
          new AcpxTranscriptParser(),
          undefined,
        );
        expect(result.code).toBeNull();
        expect(result.stderr).toContain("enroll boom");
        expect(result.settlementError?.message).toContain("close boom");
        expect(calls).toEqual(["terminate", "close"]);
      } finally {
        createJob.mockRestore();
        removeTree(dir);
      }
    },
  );
});
