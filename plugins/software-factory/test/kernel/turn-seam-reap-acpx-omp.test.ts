import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import {
  cleanupOwned,
  detachedCommand,
  type OwnedProcess,
  ownedState,
  seamWorkerCommand,
  shellNativePidCommand,
  spawnLiveSeam,
  spawnOwnedLiveSeam,
  waitDead,
  waitForOwnedPid,
  waitForPid,
  waitOwnedDead,
} from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  acpxRuntime,
  DETACH,
  fakeOmpScript,
  killGroupBestEffort,
  quote,
  READY_TIMEOUT_MS,
  SETUP_ALLOWANCE_MS,
} from "./turn-seam-reap-helpers.js";

describe("turn seam reap — acpx and omp turns", () => {
  it("reaps an acpx prompt's detached sleep, sparing a live seam", async () => {
    const dir = makeTmp("turn-seam-acpx-");
    const strayFile = path.join(dir, "stray.json");
    const releaseFile = path.join(dir, "release");
    const liveSeam = await spawnOwnedLiveSeam(dir);
    let stray: OwnedProcess | undefined;
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const runtime = acpxRuntime(dir);
      const script = [
        `${detachedCommand(seamWorkerCommand(strayFile))} </dev/null >/dev/null 2>&1 &`,
        `while [ ! -s ${quote(strayFile)} ]; do sleep 0.02; done`,
        `while [ ! -f ${quote(releaseFile)} ]; do sleep 0.02; done`,
      ].join("\n");
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        ["-c", script],
        dir,
        {
          responseMs: 0,
          noProgressMs: 0,
          abortMs: 5_000 + SPAWN_ALLOWANCE_MS,
        },
        new AcpxTranscriptParser(),
        undefined,
      );
      stray = await waitForOwnedPid(strayFile, READY_TIMEOUT_MS);
      expect({ target: stray, state: ownedState(stray) }).toEqual({
        target: stray,
        state: "owned",
      });
      fs.writeFileSync(releaseFile, "");
      const result = await running;
      running = undefined;
      expect(result.timedOut).toBe(false);
      expect(await waitOwnedDead([stray])).toEqual([]);
      expect({
        target: liveSeam.target,
        state: ownedState(liveSeam.target),
      }).toEqual({
        target: liveSeam.target,
        state: "owned",
      });
    } finally {
      fs.writeFileSync(releaseFile, "");
      await running?.catch(() => undefined);
      liveSeam.release();
      cleanupOwned([liveSeam.target, stray]);
      await reapGateProcesses(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("kills a timed-out acpx prompt's tree including outside descendants", async () => {
    const dir = makeTmp("turn-seam-acpx-timeout-");
    const outside = makeTmp("turn-seam-acpx-timeout-out-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(outside, "child.json");
    let leader: OwnedProcess | undefined;
    let child: OwnedProcess | undefined;
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const runtime = acpxRuntime(dir);
      const abortMs = 300 + SETUP_ALLOWANCE_MS;
      const script = [
        `trap "" TERM`,
        shellNativePidCommand(leaderFile),
        `${detachedCommand(seamWorkerCommand(childFile, outside))} </dev/null >/dev/null 2>&1 &`,
        `while [ ! -s ${quote(childFile)} ]; do sleep 0.02; done`,
        "wait",
      ].join("\n");
      const started = Date.now();
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        ["-c", script],
        dir,
        { responseMs: 0, noProgressMs: 0, abortMs },
        new AcpxTranscriptParser(),
        undefined,
      );
      leader = await waitForOwnedPid(leaderFile, READY_TIMEOUT_MS);
      child = await waitForOwnedPid(childFile, READY_TIMEOUT_MS);
      expect({ target: leader, state: ownedState(leader) }).toEqual({
        target: leader,
        state: "owned",
      });
      expect({ target: child, state: ownedState(child) }).toEqual({
        target: child,
        state: "owned",
      });
      expect(Date.now() - started).toBeLessThan(abortMs);
      const result = await running;
      running = undefined;
      expect(result.timedOut).toBe(true);
      expect(await waitOwnedDead([leader, child])).toEqual([]);
    } finally {
      cleanupOwned([leader, child]);
      await running?.catch(() => undefined);
      await reapGateProcesses(dir);
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("kills an aborted acpx prompt's tree", async () => {
    const dir = makeTmp("turn-seam-acpx-abort-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(dir, "child.pid");
    let leader: number | undefined;
    let child: number | undefined;
    const abort = new AbortController();
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const runtime = acpxRuntime(dir);
      const inner = `echo $$ > ${quote(childFile)}; sleep 10 </dev/null >/dev/null 2>&1`;
      const script = [
        `trap "" TERM`,
        `echo $$ > ${quote(leaderFile)}`,
        `${DETACH} sh -c ${quote(inner)} </dev/null >/dev/null 2>&1 &`,
        "wait",
      ].join("\n");
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        ["-c", script],
        dir,
        { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
        new AcpxTranscriptParser(),
        undefined,
        abort.signal,
      );
      leader = await waitForPid(leaderFile);
      child = await waitForPid(childFile);
      abort.abort();
      const result = await running;
      expect(result.aborted).toBe(true);
      expect(await waitDead([leader, child])).toEqual([]);
    } finally {
      killGroupBestEffort(leader);
      killGroupBestEffort(child);
      await reapGateProcesses(dir);
      await running?.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reaps an omp turn's detached sleep, sparing a live seam", async () => {
    const tmp = makeTmp("turn-seam-omp-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const strayFile = path.join(dir, "omp-stray.pid");
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      fakeOmpScript(strayFile),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 5_000,
    });
    const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
    let strayPid: number | undefined;
    try {
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
      });
      expect(result.stop.kind).toBe("done");
      strayPid = await waitForPid(strayFile);
      expect(await waitDead([strayPid])).toEqual([]);
      expect(hostOs().isProcessAlive(livePid)).toBe(true);
    } finally {
      releaseLive();
      killGroupBestEffort(livePid);
      killGroupBestEffort(strayPid);
      await reapGateProcesses(dir);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("kills an aborted omp turn's stray", async () => {
    const tmp = makeTmp("turn-seam-omp-abort-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const strayFile = path.join(dir, "omp-abort-stray.pid");
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      fakeOmpScript(strayFile, 5_000),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 5_000,
    });
    const abort = new AbortController();
    let strayPid: number | undefined;
    let running: ReturnType<typeof harness.turn> | undefined;
    try {
      running = harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
        signal: abort.signal,
      });
      strayPid = await waitForPid(strayFile);
      abort.abort();
      const result = await running;
      expect(result.stop.kind).toBe("cancelled");
      expect(await waitDead([strayPid])).toEqual([]);
    } finally {
      killGroupBestEffort(strayPid);
      await reapGateProcesses(dir);
      abort.abort();
      await running?.catch(() => undefined);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
