import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  HARNESS_LIVE_SETTLE_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../../src/harness/exit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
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
function yieldingOmpScript(strayFile: string): string {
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
    fake.isLive = () => true;
    fake.waitExit = () => new Promise(() => {});
    fake.script((req) => fakeTurnResult(req, { text: "yielded" }));
    const wallMs = 15_000;
    try {
      const started = Date.now();
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: wallMs },
      });
      const elapsed = Date.now() - started;
      expect(fake.calls).toHaveLength(1);
      expect(result.record.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: `harness live-settle grace ${HARNESS_LIVE_SETTLE_GRACE_MS}ms exceeded`,
      });
      // Within the live-settle grace plus slack, far short of the wall.
      expect(elapsed).toBeLessThan(HARNESS_LIVE_SETTLE_GRACE_MS + 5_000);
      expect(elapsed).toBeLessThan(wallMs);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("an omp that yields via agent_end without prompt_result exits within grace and reaps its stray", async () => {
    const tmp = makeTmp("harness-exit-omp-");
    const dir = path.join(tmp, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const strayFile = path.join(dir, "omp-yield-stray.pid");
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      yieldingOmpScript(strayFile),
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
      const started = Date.now();
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
      });
      const elapsed = Date.now() - started;
      // Yield grace + abort grace + close: bounded, far short of the wall.
      expect(elapsed).toBeLessThan(20_000);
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
    const binary = writeStubExecutable(
      tmp,
      "fake-omp.js",
      sigtermIgnoringOmpScript(strayFile, leaderFile),
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 5_000,
    });
    const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
    let strayPid: number | undefined;
    let leaderPid: number | undefined;
    try {
      const started = Date.now();
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(20_000);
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
      readyTimeoutMs: 5_000,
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
