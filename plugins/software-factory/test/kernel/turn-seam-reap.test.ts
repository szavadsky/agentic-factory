import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  emptyUsage,
  FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  SessionRef,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import {
  seamEnv,
  spawnLiveSeam,
  waitDead,
  waitForPid,
} from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

function acpxRuntime(dir: string): AcpxRuntime {
  return {
    id: "acpx-seam",
    command: { binary: "bash", prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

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

/** A harness that leaves strays without reaping, proving the kernel backstop. */
class NoReapHarness implements Harness {
  readonly id = "noreap";
  private counter = 0;

  async caps(): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: true,
      compact: "local",
      subagents: "none",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    };
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    const child = spawn("sleep", ["10"], {
      cwd: req.cwd,
      detached: true,
      stdio: "ignore",
      env: seamEnv(newSeamId()),
    });
    child.unref();
    const strayPid = child.pid!;
    fs.writeFileSync(path.join(req.cwd, "noreap-stray.pid"), String(strayPid));
    if (req.outcomePath) {
      fs.mkdirSync(path.dirname(req.outcomePath), { recursive: true });
      fs.writeFileSync(
        req.outcomePath,
        JSON.stringify({ status: "done", summary: "ok" }),
      );
    }
    const model = req.model;
    const session: SessionRef = {
      harness: this.id,
      id: `noreap-${++this.counter}`,
      cwd: req.cwd,
      model,
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "short",
      compacted: false,
    };
    const stop = { kind: "done" } as const;
    const usage = emptyUsage();
    return { stop, text: "", usage, session, model, attempts: [] };
  }
}

function fakeOmpScript(strayFile: string, promptDelayMs = 0): string {
  return `
import fs from "node:fs";
const sleeperMode = process.argv.includes("-e");
if (sleeperMode) setInterval(() => {}, 1000);
import readline from "node:readline";
import { spawn } from "node:child_process";
const stray = sleeperMode ? { pid: process.pid, unref: () => {} } : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), detached: true, stdio: "ignore" });
stray.unref();
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(strayFile)}, String(stray.pid));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
let prompted = false;
const rl = readline.createInterface({ input: process.stdin });
if (!sleeperMode) rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const respond = (data) =>
    write({ id: frame.id, type: "response", command: frame.type, success: true, data });
  if (frame.type === "get_session_stats") {
    respond(prompted
      ? { sessionId: "s", tokens: { input: 5, output: 3 }, cost: 0 }
      : { sessionId: "s", tokens: { input: 0, output: 0 }, cost: 0 });
  } else if (frame.type === "get_last_assistant_text") {
    respond({ text: "ok" });
  } else if (frame.type === "get_state") {
    respond({ sessionId: "s", model: { provider: "p", id: "m" } });
  } else if (frame.type === "prompt") {
    prompted = true;
    const answer = () => {
      write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
      write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed", sessionSettled: true });
    };
    if (${promptDelayMs} > 0) setTimeout(answer, ${promptDelayMs});
    else answer();
  }
});
`;
}

async function abortedAcpxPromptTree(): Promise<void> {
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
}

describe("turn seam reap", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a fake turn's detached sleep before settle, sparing a live seam",
    async () => {
      const root = makeTmp("turn-seam-fake-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);

      let strayPid = 0;
      let settleSawDead = false;
      let settleSawLive = false;
      fake.script((req, ctx) => {
        const child = spawn("sleep", ["10"], {
          cwd: req.cwd,
          detached: true,
          stdio: "ignore",
          env: seamEnv(newSeamId()),
        });
        child.unref();
        strayPid = child.pid!;
        ctx.writeOutcome({
          status: "done",
          summary: "ok",
        });
        return fakeTurnResult(req, { usage: { in: 5 } });
      });

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
          settle: async () => {
            settleSawDead = !(await waitDead([strayPid])).includes(strayPid);
            settleSawLive = hostOs().isProcessAlive(livePid);
            return {};
          },
        });
        expect(result.outcome?.status).toBe("done");
        expect(strayPid).toBeGreaterThan(1);
        expect(await waitDead([strayPid])).toEqual([]);
        expect(settleSawDead).toBe(true);
        expect(settleSawLive).toBe(true);
        expect(hostOs().isProcessAlive(livePid)).toBe(true);
      } finally {
        releaseLive();
        killGroupBestEffort(livePid);
        killGroupBestEffort(strayPid);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps a non-reaping harness's stray through the kernel backstop",
    async () => {
      const root = makeTmp("turn-seam-noreap-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const noreap = new NoReapHarness();
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      (runtime.harnesses as Map<string, Harness>).set("noreap", noreap);
      runtime.configs.run.aliases.architect = {
        harness: "noreap",
        model: "noreap-model",
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
        });
        expect(result.outcome?.status).toBe("done");
        const strayPid = Number(
          fs.readFileSync(path.join(dir, "noreap-stray.pid"), "utf8").trim(),
        );
        expect(await waitDead([strayPid])).toEqual([]);
      } finally {
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps a fake infra turn's stray",
    async () => {
      const root = makeTmp("turn-seam-infra-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      let strayPid = 0;
      fake.script((req) => {
        const child = spawn("sleep", ["10"], {
          cwd: req.cwd,
          detached: true,
          stdio: "ignore",
          env: seamEnv(newSeamId()),
        });
        child.unref();
        strayPid = child.pid!;
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "crash" },
          usage: { in: 1 },
        });
      });

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "architect",
        });
        expect(result.record.stop?.kind).toBe("infra");
        expect(await waitDead([strayPid])).toEqual([]);
      } finally {
        killGroupBestEffort(strayPid);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps an acpx prompt's detached sleep, sparing a live seam",
    async () => {
      const dir = makeTmp("turn-seam-acpx-");
      const strayFile = path.join(dir, "stray.pid");
      const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
      let strayPid: number | undefined;
      try {
        const runtime = acpxRuntime(dir);
        const result = await runPromptProcess(
          runtime,
          { agent: "test", env: {} },
          [
            "-c",
            [
              `${DETACH} sh -c ${quote(`echo $$ > ${quote(strayFile)}; sleep 10`)} </dev/null >/dev/null 2>&1 &`,
              `while [ ! -s ${quote(strayFile)} ]; do sleep 0.01; done`,
            ].join("\n"),
          ],
          dir,
          { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
          new AcpxTranscriptParser(),
          undefined,
        );
        expect(result.timedOut).toBe(false);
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
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "kills a timed-out acpx prompt's tree including outside descendants",
    async () => {
      const dir = makeTmp("turn-seam-acpx-timeout-");
      const outside = makeTmp("turn-seam-acpx-timeout-out-");
      const leaderFile = path.join(dir, "leader.pid");
      const childFile = path.join(dir, "child.pid");
      let leader: number | undefined;
      let child: number | undefined;
      let running: ReturnType<typeof runPromptProcess> | undefined;
      try {
        const runtime = acpxRuntime(dir);
        const inner = `cd ${quote(outside)}; echo $$ > ${quote(childFile)}; sleep 10 </dev/null >/dev/null 2>&1`;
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
          { responseMs: 0, noProgressMs: 0, abortMs: 300 },
          new AcpxTranscriptParser(),
          undefined,
        );
        leader = await waitForPid(leaderFile);
        child = await waitForPid(childFile);
        const result = await running;
        expect(result.timedOut).toBe(true);
        expect(await waitDead([leader, child])).toEqual([]);
      } finally {
        killGroupBestEffort(leader);
        killGroupBestEffort(child);
        await reapGateProcesses(dir);
        await running?.catch(() => undefined);
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "kills an aborted acpx prompt's tree",
    abortedAcpxPromptTree,
    30_000,
  );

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
