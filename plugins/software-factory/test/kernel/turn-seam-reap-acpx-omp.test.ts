import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import {
  cleanupOwned,
  type OwnedProcess,
  ownedState,
  spawnOwnedLiveSeam,
  waitForOwnedPid,
  waitOwnedDead,
} from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import {
  acpxRuntime,
  fakeOmpScript,
  READY_TIMEOUT_MS,
  SETUP_ALLOWANCE_MS,
} from "./turn-seam-reap-helpers.js";

const SLEEPER_CODE =
  "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 120000);";

function acpxTreeScript({
  leaderFile,
  childFile,
  childCwd,
  releaseFile,
}: {
  leaderFile?: string;
  childFile: string;
  childCwd?: string;
  releaseFile?: string;
}): string {
  const lines = [
    `import fs from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `if (process.argv.includes("-e")) { ${SLEEPER_CODE} } else {`,
    `  const worker = spawn(process.execPath, ["-e", ${JSON.stringify(SLEEPER_CODE)}], {`,
    `    cwd: ${JSON.stringify(childCwd)},`,
    `    detached: true,`,
    `    windowsHide: true,`,
    `    stdio: "ignore",`,
    `  });`,
    `  if (worker.pid === undefined) process.exit(3);`,
    `  worker.once("error", () => process.exit(3));`,
    `  worker.unref();`,
    `  fs.writeFileSync(${JSON.stringify(childFile)}, String(worker.pid));`,
    ...(leaderFile
      ? [
          `  fs.writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));`,
        ]
      : []),
    ...(releaseFile
      ? [
          `  const releaseTimer = setInterval(() => {`,
          `    if (fs.existsSync(${JSON.stringify(releaseFile)})) {`,
          `      clearInterval(releaseTimer);`,
          `      process.exit(0);`,
          `    }`,
          `  }, 20);`,
        ]
      : [
          `  process.on("SIGTERM", () => {});`,
          `  setInterval(() => {}, 1000);`,
        ]),
    `}`,
  ];
  return lines.join("\n");
}

describe("turn seam reap — acpx and omp turns", () => {
  it("reaps an acpx prompt's detached sleep, sparing a live seam", async () => {
    const dir = makeTmp("turn-seam-acpx-");
    const strayFile = path.join(dir, "stray.json");
    const releaseFile = path.join(dir, "release");
    const liveSeam = await spawnOwnedLiveSeam(dir);
    let stray: OwnedProcess | undefined;
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const binary = writeStubExecutable(
        dir,
        "acpx-stub",
        acpxTreeScript({ childFile: strayFile, releaseFile }),
      );
      const runtime = acpxRuntime(dir, binary);
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        [],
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
      removeTree(dir);
    }
  }, 60_000);

  it("kills a timed-out acpx prompt's tree including outside descendants", async () => {
    const dir = makeTmp("turn-seam-acpx-timeout-");
    const outside = makeTmp("turn-seam-acpx-timeout-out-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(outside, "child.json");
    let leader: OwnedProcess | undefined;
    let child: OwnedProcess | undefined;
    const liveSeam = await spawnOwnedLiveSeam(dir);
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const abortMs = 300 + SETUP_ALLOWANCE_MS;
      const binary = writeStubExecutable(
        dir,
        "acpx-stub",
        acpxTreeScript({ leaderFile, childFile, childCwd: outside }),
      );
      const runtime = acpxRuntime(dir, binary);
      const started = Date.now();
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        [],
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
      expect(ownedState(liveSeam.target)).toBe("owned");
    } finally {
      liveSeam.release();
      cleanupOwned([liveSeam.target, leader, child]);
      await running?.catch(() => undefined);
      await reapGateProcesses(dir);
      removeTree(outside);
      removeTree(dir);
    }
  }, 60_000);

  it("kills an aborted acpx prompt's tree", async () => {
    const dir = makeTmp("turn-seam-acpx-abort-");
    const leaderFile = path.join(dir, "leader.pid");
    const childFile = path.join(dir, "child.pid");
    let leader: OwnedProcess | undefined;
    let child: OwnedProcess | undefined;
    const liveSeam = await spawnOwnedLiveSeam(dir);
    const abort = new AbortController();
    let running: ReturnType<typeof runPromptProcess> | undefined;
    try {
      const binary = writeStubExecutable(
        dir,
        "acpx-stub",
        acpxTreeScript({ leaderFile, childFile }),
      );
      const runtime = acpxRuntime(dir, binary);
      running = runPromptProcess(
        runtime,
        { agent: "test", env: {} },
        [],
        dir,
        {
          responseMs: 0,
          noProgressMs: 0,
          abortMs: 10_000 + SPAWN_ALLOWANCE_MS,
        },
        new AcpxTranscriptParser(),
        undefined,
        abort.signal,
      );
      leader = await waitForOwnedPid(leaderFile, READY_TIMEOUT_MS);
      child = await waitForOwnedPid(childFile, READY_TIMEOUT_MS);
      expect(ownedState(leader)).toBe("owned");
      expect(ownedState(child)).toBe("owned");
      abort.abort();
      const result = await running;
      expect(result.aborted).toBe(true);
      expect(await waitOwnedDead([leader, child])).toEqual([]);
      expect(ownedState(liveSeam.target)).toBe("owned");
    } finally {
      liveSeam.release();
      cleanupOwned([liveSeam.target, leader, child]);
      await reapGateProcesses(dir);
      await running?.catch(() => undefined);
      removeTree(dir);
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
      fakeOmpScript(strayFile, 5_000),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 5_000,
    });
    const liveSeam = await spawnOwnedLiveSeam(dir);
    let stray: OwnedProcess | undefined;
    let running: ReturnType<typeof harness.turn> | undefined;
    try {
      running = harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: {
          responseMs: 0,
          noProgressMs: 0,
          abortMs: 10_000 + SPAWN_ALLOWANCE_MS,
        },
      });
      stray = await waitForOwnedPid(strayFile, READY_TIMEOUT_MS);
      expect(ownedState(stray)).toBe("owned");
      const result = await running;
      expect(result.stop.kind).toBe("done");
      expect(await waitOwnedDead([stray])).toEqual([]);
      expect(ownedState(liveSeam.target)).toBe("owned");
    } finally {
      await running?.catch(() => undefined);
      liveSeam.release();
      cleanupOwned([liveSeam.target, stray]);
      await reapGateProcesses(dir);
      removeTree(tmp);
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
    const liveSeam = await spawnOwnedLiveSeam(dir);
    let stray: OwnedProcess | undefined;
    let running: ReturnType<typeof harness.turn> | undefined;
    try {
      running = harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: {
          responseMs: 0,
          noProgressMs: 0,
          abortMs: 10_000 + SPAWN_ALLOWANCE_MS,
        },
        signal: abort.signal,
      });
      stray = await waitForOwnedPid(strayFile, READY_TIMEOUT_MS);
      expect(ownedState(stray)).toBe("owned");
      abort.abort();
      const result = await running;
      expect(result.stop.kind).toBe("cancelled");
      expect(await waitOwnedDead([stray])).toEqual([]);
      expect(ownedState(liveSeam.target)).toBe("owned");
    } finally {
      liveSeam.release();
      cleanupOwned([liveSeam.target, stray]);
      await reapGateProcesses(dir);
      abort.abort();
      await running?.catch(() => undefined);
      removeTree(tmp);
    }
  }, 30_000);
});
