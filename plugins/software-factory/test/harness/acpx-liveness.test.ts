import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import {
  isChildGroupAlive,
  registerChildGroup,
  terminateAllChildGroups,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";
import type { ChildGroupClaim } from "../../src/core/types.js";
import { promptGroupIsLive } from "../../src/harness/acpx/liveness.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import type { SessionRef } from "../../src/harness/types.js";
import { makeTmp } from "../helpers/tmp.js";
if (process.platform === "win32") setDefaultTimeout(60_000);

function runtimeFor(dir: string): AcpxRuntime {
  return {
    id: "acpx-live",
    command: { binary: "bash", prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

function sessionFor(dir: string, id: string): SessionRef {
  return {
    harness: "acpx-live",
    id,
    cwd: dir,
    model: { id: "fake-model" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
  };
}

async function promptChild(dir: string, script: string, name: string) {
  const runtime = runtimeFor(dir);
  await runPromptProcess(
    runtime,
    { agent: "test", env: {} },
    ["-c", script],
    dir,
    { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
    new AcpxTranscriptParser(),
    undefined,
    undefined,
    name,
  );
  return runtime;
}

function lingeringGroupKeepsSessionLive(): void {
  it.skipIf(process.platform === "win32")(
    "reaps a lingering child in its prompt group instead of keeping it live",
    async () => {
      const dir = makeTmp("acpx-live-");
      const name = "lingering";
      try {
        const runtime = await promptChild(
          dir,
          "(sleep 30 >/dev/null 2>&1 &); exit 0",
          name,
        );
        // The turn seam reaps the stray, so the session drops like an exited group.
        expect(runtime.activePids?.has(name)).toBe(false);
        expect(
          promptGroupIsLive(runtime.activePids, sessionFor(dir, name)),
        ).toBe(false);
        const survivors = (hostOs().processes() ?? []).filter(
          (proc) =>
            proc.pid !== process.pid &&
            proc.cwd !== undefined &&
            (proc.cwd === path.resolve(dir) ||
              proc.cwd.startsWith(`${path.resolve(dir)}${path.sep}`)),
        );
        expect(survivors).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

function exitedGroupIsDropped(): void {
  it("drops a session whose prompt group exited with the process", async () => {
    const dir = makeTmp("acpx-dead-");
    const name = "gone";
    try {
      const runtime = await promptChild(dir, "exit 0", name);
      expect(runtime.activePids?.has(name)).toBe(false);
      expect(promptGroupIsLive(runtime.activePids, sessionFor(dir, name))).toBe(
        false,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
}

function onlyEsrchProvesGone(): void {
  it("treats only ESRCH as proof that a prompt group is gone", () => {
    const original = process.kill;
    try {
      process.kill = (() => {
        const error = new Error("not permitted") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }) as typeof process.kill;
      expect(isChildGroupAlive(12_345)).toBe(true);

      process.kill = (() => {
        const error = new Error("no such process") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }) as typeof process.kill;
      expect(isChildGroupAlive(12_345)).toBe(false);
    } finally {
      process.kill = original;
    }
  });
}

function staleLivenessKeepsNewerClaim(): void {
  it("a stale liveness callback cannot unregister a newer claim for the same pid", async () => {
    const os = hostOs();
    const originalIsGroupAlive = os.isGroupAlive;
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const pid = 999_912;
    const name = "reused";
    const activePids = new Map<string, ChildGroupClaim>();
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let current: string | undefined = "first";
    let newer: ChildGroupClaim | undefined;
    try {
      os.processStartTime = (target) =>
        target === pid ? current : originalStartTime(target);
      const stale = registerChildGroup(pid);
      if (stale === undefined) throw new Error("claim missing");
      current = "second";
      newer = registerChildGroup(pid);
      activePids.set(name, stale);
      os.isGroupAlive = () => false;
      os.killGroup = (pgid, signal) => {
        signals.push({ pgid, signal });
      };
      expect(promptGroupIsLive(activePids, sessionFor("/tmp", name))).toBe(
        false,
      );
      expect(activePids.has(name)).toBe(false);
      await terminateAllChildGroups(0);
      expect(
        signals.filter((call) => call.pgid === pid).map((call) => call.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      os.isGroupAlive = originalIsGroupAlive;
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(newer);
      activePids.clear();
    }
  });
}

describe("acpx prompt child liveness", () => {
  lingeringGroupKeepsSessionLive();
  exitedGroupIsDropped();
  onlyEsrchProvesGone();
  staleLivenessKeepsNewerClaim();
});
