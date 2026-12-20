import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  HARNESS_KILL_GRACE_MS,
  HARNESS_LIVE_SETTLE_GRACE_MS,
  HARNESS_STDIN_SETTLE_MS,
  HARNESS_TERM_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../../src/harness/exit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { spawnLiveSeam, waitDead, waitForPid } from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

const agentVars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

// Post-yield budget for the shared exit chain plus slack for load-delayed replies.
const YIELD_EXIT_BOUND_MS =
  HARNESS_YIELD_GRACE_MS +
  HARNESS_STDIN_SETTLE_MS +
  HARNESS_TERM_GRACE_MS +
  HARNESS_KILL_GRACE_MS +
  5_000;

// Loaded Windows spawns take ~10s (helpers/host-latency.ts), so the omp
// protocol ready handshake must outlast the spawn, not only the idle case.
const READY_TIMEOUT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A fake omp that yields via `agent_end` but never sends `prompt_result`: the
 * FI-108 shape where stdin stays open and the record would idle until the
 * wall bound without the shared yield grace.
 */
function yieldingOmpScript(strayFile: string, yieldFile: string): string {
  return `import fs from "node:fs";
const sleeperMode = process.argv.includes("-e");
import readline from "node:readline";
import { spawn } from "node:child_process";
const stray = sleeperMode ? { pid: process.pid, unref: () => {} } : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), detached: true, stdio: "ignore" });
stray.unref();
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(strayFile)}, String(stray.pid));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
    fs.writeFileSync(${JSON.stringify(yieldFile)}, String(Date.now()));
    write({ type: "agent_end", yielded: true, messages: [] });
    // No prompt_result: the harness yielded but never settles the prompt.
  } else if (frame.type === "get_session_stats") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { sessionId: "s", tokens: { input: 5, output: 3 }, cost: 0 } });
  } else if (frame.type === "get_last_assistant_text") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { text: "yielded" } });
  } else if (frame.type === "get_state") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { sessionId: "s" } });
  }
});
// Ignore stdin close: only the shared term/kill path reaps this child.
setInterval(() => {}, 1000);
`;
}

/**
 * A fake omp that yields like above but also ignores SIGTERM: only SIGKILL
 * from the shared exit path reaps it and its stray.
 */
function sigtermIgnoringOmpScript(
  strayFile: string,
  leaderFile: string,
  yieldFile: string,
): string {
  return `import fs from "node:fs";
const sleeperMode = process.argv.includes("-e");
import readline from "node:readline";
import { spawn } from "node:child_process";
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
const stray = sleeperMode ? { pid: process.pid, unref: () => {} } : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), detached: true, stdio: "ignore" });
stray.unref();
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(strayFile)}, String(stray.pid));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
    fs.writeFileSync(${JSON.stringify(yieldFile)}, String(Date.now()));
    write({ type: "agent_end", yielded: true, messages: [] });
  } else if (frame.type === "get_session_stats") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { sessionId: "s", tokens: { input: 5, output: 3 }, cost: 0 } });
  } else if (frame.type === "get_last_assistant_text") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { text: "yielded" } });
  } else if (frame.type === "get_state") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { sessionId: "s" } });
  }
});
setInterval(() => {}, 1000);
`;
}

/**
 * A fake omp whose parent yields while a subarchitect child still runs: the
 * prompt_result stays unsettled for 6s, past the 2s yield grace. The
 * session_settled wait owns the bound up to the wall, so the turn must
 * survive the grace and report done.
 */
function subarchitectOmpScript(): string {
  return `import readline from "node:readline";
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
let stats = { sessionId: "s", tokens: { input: 0, output: 0 }, cost: 0 };
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    stats = { sessionId: "s", tokens: { input: 5, output: 3 }, cost: 0.001 };
    write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
    write({ type: "agent_end", yielded: true, messages: [] });
    write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed", sessionSettled: false });
    setTimeout(() => write({ type: "session_settled" }), 6000);
  } else if (frame.type === "get_session_stats") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: stats });
  } else if (frame.type === "get_last_assistant_text") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { text: "sub done" } });
  } else if (frame.type === "get_state") {
    write({ id: frame.id, type: "response", command: frame.type, success: true, data: { sessionId: "s" } });
  }
});
`;
}

describe("harness exit lifecycle", () => {
  it("a yielded-never-exits fake ends its record within grace, not the wall", async () => {
    const root = makeTmp("harness-exit-fake-");
    const dir = path.join(root, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    // Yields (turn returns done, no outcome) but never exits.
    const liveChecks: number[] = [];
    fake.isLive = () => {
      liveChecks.push(Date.now());
      return true;
    };
    fake.waitExit = () => new Promise(() => {});
    let yieldedAtMs = 0;
    fake.script((req) => {
      yieldedAtMs = Date.now();
      return fakeTurnResult(req, { text: "yielded" });
    });
    // The wall runs from turn start, so pre-yield kernel setup under gate
    // load must not eat the grace window and truncate it to the wall.
    const wallMs = 15_000 + SPAWN_ALLOWANCE_MS;
    try {
      const startedMs = Date.now();
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: wallMs },
      });
      const finishedMs = Date.now();
      expect(fake.calls).toHaveLength(1);
      expect(yieldedAtMs).toBeGreaterThan(0);
      expect(liveChecks.length).toBeGreaterThan(1);
      // The live-settle grace decision is the wait loop's end: from the first
      // liveness probe to the probe that ends the wait, before stray cleanup,
      // record commit and status refresh.
      const graceWaitMs = liveChecks[liveChecks.length - 1]! - liveChecks[0]!;
      expect(liveChecks[0]!).toBeGreaterThanOrEqual(yieldedAtMs);
      expect(graceWaitMs).toBeGreaterThanOrEqual(HARNESS_LIVE_SETTLE_GRACE_MS);
      expect(graceWaitMs).toBeLessThan(HARNESS_LIVE_SETTLE_GRACE_MS + 5_000);
      // Record and cleanup still fit the original per-test bound.
      expect(finishedMs - startedMs).toBeLessThan(20_000);
      expect(result.record.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: `harness live-settle grace ${HARNESS_LIVE_SETTLE_GRACE_MS}ms exceeded`,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("an omp that yields via agent_end without prompt_result exits within grace and reaps its stray", async () => {
    const tmp = makeTmp("harness-exit-omp-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const strayFile = path.join(dir, "omp-yield-stray.pid");
    const yieldFile = path.join(dir, "omp-yield.at");
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      yieldingOmpScript(strayFile, yieldFile),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: READY_TIMEOUT_MS,
    });
    const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
    let strayPid: number | undefined;
    try {
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
      });
      // Grace is measured from the yield, not turn start, so setup cost is
      // not grace and a wall ending (grace disabled) reports the abort tier
      // and blows past the bound.
      expect(
        Date.now() - Number(fs.readFileSync(yieldFile, "utf8")),
      ).toBeLessThan(YIELD_EXIT_BOUND_MS);
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "no-progress timeout 2000ms exceeded",
      });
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

  it("an omp that yields and ignores SIGTERM is SIGKILLed and reaped", async () => {
    const tmp = makeTmp("harness-exit-omp-kill-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const strayFile = path.join(dir, "omp-kill-stray.pid");
    const leaderFile = path.join(dir, "omp-kill-leader.pid");
    const yieldFile = path.join(dir, "omp-kill-yield.at");
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      sigtermIgnoringOmpScript(strayFile, leaderFile, yieldFile),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: READY_TIMEOUT_MS,
    });
    const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
    let strayPid: number | undefined;
    let leaderPid: number | undefined;
    try {
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
      });
      // Grace is measured from the yield, not turn start, so setup cost is
      // not grace and a wall ending (grace disabled) reports the abort tier
      // and blows past the bound.
      expect(
        Date.now() - Number(fs.readFileSync(yieldFile, "utf8")),
      ).toBeLessThan(YIELD_EXIT_BOUND_MS);
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "no-progress timeout 2000ms exceeded",
      });
      strayPid = await waitForPid(strayFile);
      leaderPid = await waitForPid(leaderFile);
      expect(await waitDead([leaderPid, strayPid])).toEqual([]);
      expect(hostOs().isProcessAlive(livePid)).toBe(true);
    } finally {
      releaseLive();
      killGroupBestEffort(livePid);
      killGroupBestEffort(strayPid);
      killGroupBestEffort(leaderPid);
      await reapGateProcesses(dir);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("an omp agent_end before an unsettled prompt_result waits for session_settled past the yield grace", async () => {
    const tmp = makeTmp("harness-exit-omp-settle-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      subarchitectOmpScript(),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: READY_TIMEOUT_MS,
    });
    try {
      const started = Date.now();
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
      });
      const elapsed = Date.now() - started;
      // Past the 6s settle, not cut at the 2s yield grace.
      expect(result.stop).toEqual({ kind: "done" });
      expect(elapsed).toBeGreaterThanOrEqual(5_500);
      expect(elapsed).toBeLessThan(30_000);
    } finally {
      await reapGateProcesses(dir);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "an acpx prompt result that never exits is killed within grace and still done",
    async () => {
      const dir = makeTmp("harness-exit-acpx-");
      const strayFile = path.join(dir, "stray.pid");
      const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
      let strayPid: number | undefined;
      try {
        const runtime: AcpxRuntime = {
          id: "acpx-seam",
          command: { binary: "bash", prefix: [] },
          acpx: { agent: "test", env: {} },
          retention: "short",
          sessionDir: dir,
          activePids: new Map(),
        };
        const script = [
          `echo $$ > /dev/null`,
          `sh -c ${quote(`echo $$ > ${quote(strayFile)}; sleep 30`)} </dev/null >/dev/null 2>&1 &`,
          // The settled prompt result: request then its end_turn result.
          `echo ${quote(JSON.stringify({ method: "session/prompt", id: 1 }))}`,
          `echo ${quote(JSON.stringify({ id: 1, result: { stopReason: "end_turn", usage: { input: 5, output: 3 } } }))}`,
          `while [ ! -s ${quote(strayFile)} ]; do sleep 0.01; done`,
          // Yielded but never exits: only the shared grace may end it.
          `sleep 30`,
        ].join("\n");
        const started = Date.now();
        const result = await runPromptProcess(
          runtime,
          { agent: "test", env: {} },
          ["-c", script],
          dir,
          { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
          new AcpxTranscriptParser(),
          undefined,
        );
        const elapsed = Date.now() - started;
        expect(result.timedOut).toBe(false);
        expect(elapsed).toBeLessThan(HARNESS_YIELD_GRACE_MS + 10_000);
        expect(elapsed).toBeLessThan(30_000);
        strayPid = await waitForPid(strayFile);
        expect(await waitDead([strayPid])).toEqual([]);
        expect(hostOs().isProcessAlive(livePid)).toBe(true);
      } finally {
        releaseLive();
        killGroupBestEffort(livePid);
        killGroupBestEffort(strayPid);
        await reapGateProcesses(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
