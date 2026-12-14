/**
 * The spike's wedges, as live child processes: a silent acpx prompt child and
 * an externally killed one whose descendant holds the inherited stdio pipes.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { classifyProcess } from "../../src/harness/acpx/turn/attempts.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { ChildGroupClaim } from "../../src/core/types.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  emptyUsage,
  FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { waitDead, waitForCondition, waitForPids } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "../kernel/agent-runtime-fixtures.js";
import { outcome } from "../kernel/test-env.js";
if (process.platform === "win32") setDefaultTimeout(60_000);

/** A child that writes nothing and never exits: the silent turn's reproduction. */
const SILENT_SCRIPT = "setInterval(() => {}, 1_000);\n";

/** A descendant that inherits its parent's stdout/stderr and outlives it. */
const SURVIVOR_SCRIPT = "setInterval(() => {}, 1_000);\n";

/**
 * A leader that leaves a detached survivor holding its inherited stdio, the
 * shape of a dead tool process: our `close` waits on pipes the survivor owns.
 */
function orphanedStdioScript(
  survivorPidFile: string,
  survivorScript: string,
): string {
  return `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const survivor = spawn(process.execPath, [${JSON.stringify(survivorScript)}], {
  detached: true,
  stdio: "inherit",
});
fs.writeFileSync(${JSON.stringify(survivorPidFile)}, String(survivor.pid));
survivor.unref();
setInterval(() => {}, 1_000);
`;
}

function runtimeForScript(dir: string): AcpxRuntime {
  return {
    id: "acpx-liveness",
    command: { binary: process.execPath, prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

function runScript(
  dir: string,
  script: string,
  timeouts: { responseMs: number; noProgressMs: number; abortMs: number },
  name: string,
) {
  const runtime = runtimeForScript(dir);
  const parser = new AcpxTranscriptParser();
  const pending = runPromptProcess(
    runtime,
    runtime.acpx,
    [script],
    dir,
    timeouts,
    parser,
    undefined,
    undefined,
    name,
  );
  return { runtime, parser, pending };
}

/** Kills a pid best-effort; the turn's own reap may already have taken it. */
function kill(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

const vars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers: "none",
  steers_index: "none",
};

/**
 * The acpx prompt seam behind a kernel turn: the silent child runs through
 * the real process and classification path, so the chain sees exactly the
 * stop the adapter would report.
 */
class PromptChildHarness implements Harness {
  readonly pids = new Map<string, ChildGroupClaim>();
  private counter = 0;

  constructor(
    readonly id: string,
    private readonly script: string,
    private readonly sessionDir: string,
  ) {}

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
    const runtime = {
      ...runtimeForScript(this.sessionDir),
      id: this.id,
      activePids: this.pids,
    };
    const name = `${this.id}-${++this.counter}`;
    const parser = new AcpxTranscriptParser();
    const processResult = await runPromptProcess(
      runtime,
      runtime.acpx,
      [this.script],
      req.cwd,
      req.timeouts,
      parser,
      undefined,
      req.signal,
      name,
      undefined,
      req.onDeadline,
    );
    const stop = classifyProcess(processResult, parser.result(), req.timeouts);
    return {
      stop,
      text: "",
      usage: emptyUsage(),
      model: req.model,
      session: {
        harness: this.id,
        id: name,
        cwd: req.cwd,
        model: req.model,
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      },
      attempts: [{ model: req.model, stop, usage: emptyUsage() }],
    };
  }
}

function silentTurn(): void {
  it("ends a silent turn at the no-progress tier instead of the abort wall", async () => {
    const dir = makeTmp("acpx-silent-");
    try {
      const script = path.join(dir, "silent.js");
      fs.writeFileSync(script, SILENT_SCRIPT);
      const timeouts = { responseMs: 0, noProgressMs: 100, abortMs: 60_000 };
      const started = Date.now();
      const { pending, parser } = runScript(dir, script, timeouts, "silent");
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("no-progress");
      expect(result.probeNote).toBe(
        "unprobeable: no-progress silence, acpx never answers mid-turn",
      );
      expect(classifyProcess(result, parser.result(), timeouts)).toEqual({
        kind: "infra",
        cause: "timeout",
        details:
          "no-progress timeout 100ms exceeded (probe: unprobeable: no-progress silence, acpx never answers mid-turn)",
      });
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
}

function streamedProgress(): void {
  it("counts only consecutive silence: stdout restarts the fire count", async () => {
    const dir = makeTmp("acpx-progress-");
    try {
      const script = path.join(dir, "streaming.js");
      // A line every 75ms for 1.5s: ten times one 400ms no-progress window,
      // so a cumulative instead of consecutive count would end the turn.
      const ticks = Array.from(
        { length: 20 },
        () =>
          `await new Promise((resolve) => setTimeout(resolve, 75)); fs.writeSync(1, "tick\\n");`,
      ).join("\n");
      fs.writeFileSync(script, `const fs = require("node:fs");\n${ticks}\n`);
      const timeouts = { responseMs: 0, noProgressMs: 400, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "streaming");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
}

function openToolCallSilence(): void {
  it("keeps an open tool call alive through a long silent stretch", async () => {
    const dir = makeTmp("acpx-tool-call-");
    try {
      const script = path.join(dir, "tool-call.js");
      // An in-progress tool call is real work: the 2s gap between its start
      // and completion must outlast the 300ms no-progress window undisturbed.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "slow tool",
      kind: "other",
      status: "in_progress",
    },
  },
});
setTimeout(() => {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "liveness",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      },
    },
  });
}, 2000);
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 300, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "tool-call");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1800);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("ends a never-returning tool call at the abort tier", async () => {
    const dir = makeTmp("acpx-tool-call-abort-");
    try {
      const script = path.join(dir, "tool-call-abort.js");
      // An in-progress tool call suppresses the no-progress tier, so only the
      // abort wall can end a tool call that never returns.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "never returning tool",
      kind: "other",
      status: "in_progress",
    },
  },
});
setInterval(() => {}, 1_000);
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 300, abortMs: 1800 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "tool-call-abort");
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("abort");
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(1800);
      expect(elapsed).toBeLessThan(15_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
}

function externalKill(): void {
  it("ends promptly when an external kill leaves a survivor holding the pipes", async () => {
    const dir = makeTmp("acpx-killed-");
    let leaderPid: number | undefined;
    let survivorPid: number | undefined;
    try {
      const survivorScript = path.join(dir, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(dir, "survivor.pid");
      const script = path.join(dir, "leader.js");
      fs.writeFileSync(
        script,
        orphanedStdioScript(survivorPidFile, survivorScript),
      );
      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const { runtime, parser, pending } = runScript(
        dir,
        script,
        timeouts,
        "killed",
      );
      const killedClaim = runtime.activePids?.get("killed");
      leaderPid = killedClaim?.pid;
      if (leaderPid === undefined) throw new Error("prompt child pid missing");
      [survivorPid] = await waitForPids(survivorPidFile);
      // Kill the leader only: its detached descendant keeps the inherited
      // stdout/stderr write ends, so the child's `close` never arrives.
      process.kill(leaderPid, "SIGTERM");
      const raced = await Promise.race([
        pending,
        Bun.sleep(15_000).then(() => undefined),
      ]);
      if (raced === undefined) {
        throw new Error("the turn did not resolve after the external kill");
      }
      expect(raced.timedOut).toBe(false);
      expect(raced.aborted).toBe(false);
      const stop = classifyProcess(raced, parser.result(), timeouts);
      if (process.platform === "win32") {
        // A Windows external kill is `TerminateProcess`: exit 1, no signal.
        expect(raced.code).toBe(1);
        expect(raced.signal).toBeNull();
        expect(stop).toMatchObject({ kind: "infra", cause: "crash" });
        if (stop.kind !== "infra") throw new Error("expected an infra stop");
        expect(stop.details).toContain(`cli pid ${leaderPid}`);
      } else {
        expect(stop).toEqual({ kind: "cancelled" });
      }
      // Let the turn's own reap and this cleanup land before the test ends.
      await pending.catch(() => {});
    } finally {
      kill(survivorPid);
      kill(leaderPid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
}

function normalExitSurvivor(): void {
  it("reaps a survivor holding the pipes when the prompt leader exits normally", async () => {
    const dir = makeTmp("acpx-normal-exit-");
    let survivorPid: number | undefined;
    try {
      const survivorScript = path.join(dir, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(dir, "survivor.pid");
      const script = path.join(dir, "leader.js");
      fs.writeFileSync(
        script,
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          `const survivor = spawn(process.execPath, [${JSON.stringify(survivorScript)}], { detached: true, stdio: "inherit" });`,
          `fs.writeFileSync(${JSON.stringify(survivorPidFile)}, String(survivor.pid));`,
          "survivor.unref();",
        ].join("\n"),
      );
      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const { pending } = runScript(dir, script, timeouts, "normal-exit");
      [survivorPid] = await waitForPids(survivorPidFile);
      if (survivorPid === undefined) throw new Error("survivor pid missing");
      const result = await pending;
      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(await waitDead([survivorPid])).toEqual([]);
    } finally {
      kill(survivorPid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
}

function fallbackHandoff(): void {
  it("hands a silent primary turn to its configured fallback and records the tier", async () => {
    const root = makeTmp("acpx-liveness-chain-");
    try {
      const script = path.join(root, "silent.js");
      fs.writeFileSync(script, SILENT_SCRIPT);
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      runtime.harnesses = new Map<string, Harness>([
        [
          "silent-acpx",
          new PromptChildHarness(
            "silent-acpx",
            script,
            path.join(root, "sessions"),
          ),
        ],
        ["fake", fake],
      ]);
      runtime.configs.run.aliases.architect = {
        harness: "silent-acpx",
        model: "silent-model",
        fallbacks: [{ harness: "fake", model: "fake-architect" }],
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## decided\n");
          ctx.writeOutcome(
            outcome({ summary: "fallback ran", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const timeouts = { responseMs: 0, noProgressMs: 100, abortMs: 60_000 };
      const started = Date.now();
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
        timeouts,
      });

      expect(fake.calls).toHaveLength(1);
      expect(result.outcome?.status).toBe("done");
      expect(result.outcome?.summary).toBe("fallback ran");
      expect(result.record.attempts?.map((attempt) => attempt.harness)).toEqual(
        ["silent-acpx", "fake"],
      );
      expect(result.record.attempts?.[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "timeout",
        details:
          "no-progress timeout 100ms exceeded (probe: unprobeable: no-progress silence, acpx never answers mid-turn)",
      });
      // The record file, not only the in-memory result, names the failed tier.
      const persisted = (await runtime.store.listRecords()).at(-1);
      expect(persisted?.attempts?.[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "timeout",
      });
      expect(persisted?.stop).toEqual({ kind: "done" });
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
}

function selfKilledTurn(): void {
  it("ends an externally killed turn promptly with a record", async () => {
    const root = makeTmp("acpx-kill-chain-");
    let survivorPid: number | undefined;
    const pendingRuns: Promise<unknown>[] = [];
    try {
      const survivorScript = path.join(root, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(root, "survivor.pid");
      const script = path.join(root, "leader.js");
      fs.writeFileSync(
        script,
        orphanedStdioScript(survivorPidFile, survivorScript),
      );
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      const harness = new PromptChildHarness(
        "acpx-kill",
        script,
        path.join(root, "sessions"),
      );
      runtime.harnesses = new Map<string, Harness>([
        ["acpx-kill", harness],
        ["fake", fake],
      ]);
      runtime.configs.run.aliases.architect = {
        harness: "acpx-kill",
        model: "kill-model",
        fallbacks: [{ harness: "fake", model: "fake-architect" }],
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## decided\n");
          ctx.writeOutcome(
            outcome({ summary: "fallback after kill", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const started = Date.now();
      const pending = runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
        timeouts,
      });
      pendingRuns.push(pending);
      await waitForCondition(
        () => harness.pids.size > 0,
        "the prompt child pid",
      );
      const leaderPid = [...harness.pids.values()][0]?.pid;
      if (leaderPid === undefined) throw new Error("prompt child pid missing");
      [survivorPid] = await waitForPids(survivorPidFile);
      // Kill only the leader: the detached survivor keeps the stdio pipes.
      process.kill(leaderPid, "SIGTERM");
      const result = await Promise.race([
        pending,
        Bun.sleep(timeouts.abortMs).then(() => undefined),
      ]);
      if (result === undefined) {
        throw new Error("the turn did not resolve after the external kill");
      }
      const persisted = (await runtime.store.listRecords()).at(-1);
      if (process.platform === "win32") {
        expect(result.outcome?.status).toBe("done");
        expect(fake.calls).toHaveLength(1);
        expect(result.record.attempts?.[0]?.stop).toMatchObject({
          kind: "infra",
          cause: "crash",
        });
        expect(persisted?.attempts?.[0]?.stop).toMatchObject({
          kind: "infra",
          cause: "crash",
        });
        const persistedCrash = persisted?.attempts?.[0]?.stop;
        if (persistedCrash?.kind !== "infra") {
          throw new Error("expected a persisted infra stop");
        }
        expect(persistedCrash.details).toContain(`cli pid ${leaderPid}`);
        expect(persisted?.stop).toEqual({ kind: "done" });
      } else {
        // POSIX SIGTERM without a result is the caller's cancellation; the
        // turn still resolves and is recorded instead of waiting for close.
        expect(result.record.stop).toEqual({ kind: "cancelled" });
        expect(persisted?.stop).toEqual({ kind: "cancelled" });
      }
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      kill(survivorPid);
      await Promise.all(pendingRuns.map((run) => run.catch(() => {})));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
}

describe("acpx turn liveness", () => {
  silentTurn();
  streamedProgress();
  openToolCallSilence();
  externalKill();
  normalExitSurvivor();
  selfKilledTurn();
  fallbackHandoff();
});
