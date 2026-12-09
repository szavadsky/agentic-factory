import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type {
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { turnWithTimeout } from "../../src/kernel/agent/turn-timeout.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { DEFAULT_INFRA_RETRY_MS } from "../../src/kernel/launch-bounds.js";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptWork,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

/**
 * Fake omp RPC scripts. Env tunes the shape: FAKE_TOOL_START=1,
 * FAKE_STEER_REPLY (+FAKE_STEER_REPLY_DELAY_MS), FAKE_TOOL_DONE_MS completes
 * the tool and the prompt. Mirrors the silence-probe fake so the wall test
 * drives the same adapter path. The yield fake stays silent until probed:
 * it acks the steer, yields while the reply is pending, then sends a
 * `Silent 60` text that must not be consumed as the probe reply.
 */
const OMP_PREAMBLE = `#!/usr/bin/env bun
if (process.argv.includes("--version")) { console.log("omp 19.4.5"); process.exit(0); }
const readline = require("node:readline");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "ready", protocolVersion: 1 });
let promptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const abortResult = () => { if (promptId) out({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true }); };
const ack = (msg) => out({ id: msg.id, type: "response", command: msg.type, success: true, data: msg.type === "get_last_assistant_text" ? { text: "tool result ok" } : { tokens: { input: 0, output: 0 }, cost: 0 } });
const say = (text) => out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
`;
const PROBE_OMP =
  OMP_PREAMBLE +
  `rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "prompt") {
    promptId = msg.id;
    if (process.env.FAKE_TOOL_START === "1") out({ type: "tool_execution_start", toolCallId: "t1", tool: "bash" });
    const doneMs = Number(process.env.FAKE_TOOL_DONE_MS || "0");
    if (doneMs > 0) setTimeout(() => {
      if (process.env.FAKE_TOOL_START === "1") out({ type: "tool_execution_end", toolCallId: "t1", status: "completed" });
      out({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
    }, doneMs);
  } else if (msg.type === "abort") abortResult();
  else if (msg.type === "steer") {
    out({ id: msg.id, type: "response", command: "steer", success: true, data: {} });
    const reply = process.env.FAKE_STEER_REPLY;
    if (reply) setTimeout(() => say(reply), Number(process.env.FAKE_STEER_REPLY_DELAY_MS || "50"));
  } else ack(msg);
});
`;
const YIELD_OMP =
  OMP_PREAMBLE +
  `rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "prompt") promptId = msg.id;
  else if (msg.type === "abort") abortResult();
  else if (msg.type === "steer") {
    out({ id: msg.id, type: "response", command: "steer", success: true, data: {} });
    setTimeout(() => out({ type: "agent_end" }), 20);
    setTimeout(() => say("Silent 60"), 60);
  } else ack(msg);
});
`;

function ompHarnessFor(script: string): {
  harness: OmpHarness;
  cleanup: () => void;
} {
  const dir = makeTmp("omp-wall-");
  const binary = path.join(dir, "fake-omp.js");
  fs.writeFileSync(binary, script, { mode: 0o755 });
  const harness = new OmpHarness({
    retention: "short",
    binary,
    sessionDir: path.join(dir, "sessions"),
    envAllowlist: [
      "FAKE_TOOL_START",
      "FAKE_STEER_REPLY",
      "FAKE_STEER_REPLY_DELAY_MS",
      "FAKE_TOOL_DONE_MS",
      "FAKE_STEER_LOG",
    ],
    readyTimeoutMs: 5_000,
  });
  return {
    harness,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function withFakeEnv(
  vars: Record<string, string>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) saved[key] = process.env[key];
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("probe kernel wall", () => {
  it("an omp Silent wait survives past abortMs and completes", async () => {
    const { harness, cleanup } = ompHarnessFor(PROBE_OMP);
    try {
      let elapsed = 0;
      await withFakeEnv(
        {
          FAKE_TOOL_START: "1",
          FAKE_STEER_REPLY: "Silent 60",
          FAKE_TOOL_DONE_MS: "900",
        },
        async () => {
          const started = Date.now();
          const result = await turnWithTimeout(
            harness,
            {
              model: { id: "local-host/lamp-mini-free" },
              cwd: os.tmpdir(),
              prompt: "wait",
              timeouts: { responseMs: 150, noProgressMs: 150, abortMs: 600 },
            },
            { graceMs: 50 },
          );
          elapsed = Date.now() - started;
          expect(result.stop).toEqual({ kind: "done" });
        },
      );
      expect(elapsed).toBeGreaterThan(600);
    } finally {
      cleanup();
    }
  }, 20_000);

  it("an omp Silent wait past the cap ends at the cap naming probe and cap", async () => {
    const { harness, cleanup } = ompHarnessFor(PROBE_OMP);
    try {
      let elapsed = 0;
      await withFakeEnv(
        { FAKE_TOOL_START: "1", FAKE_STEER_REPLY: "Silent 60" },
        async () => {
          const started = Date.now();
          const result = await turnWithTimeout(
            harness,
            {
              model: { id: "local-host/lamp-mini-free" },
              cwd: os.tmpdir(),
              prompt: "wait",
              timeouts: { responseMs: 150, noProgressMs: 150, abortMs: 600 },
            },
            { graceMs: 50 },
          );
          elapsed = Date.now() - started;
          expect(result.stop.kind).toBe("infra");
          const details =
            result.stop.kind === "infra" ? (result.stop.details ?? "") : "";
          expect(details).toContain("abort timeout 600ms exceeded");
          expect(details).toContain("probe: reply Silent 60min");
          expect(details).toContain("wall capped at 1200ms");
        },
      );
      // The wall fires at the cap (turn start + 2 x abortMs = 1200ms), not at
      // the abort bound: a multiplier below 2x resolves early and goes red.
      expect(elapsed).toBeGreaterThanOrEqual(1200);
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      cleanup();
    }
  }, 20_000);

  it("several extensions re-arm the wall and never shorten it", async () => {
    const root = makeTmp("wall-rearm-");
    try {
      const hanging: Harness = {
        id: "ext",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          const start = Date.now();
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 350, note: "first" }),
            50,
          );
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 900, note: "second" }),
            100,
          );
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 250, note: "third" }),
            150,
          );
          return new Promise<TurnResult>(() => {});
        },
      };
      const started = Date.now();
      const result = await turnWithTimeout(
        hanging,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 300 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      expect(result.stop.kind).toBe("infra");
      const details =
        result.stop.kind === "infra" ? (result.stop.details ?? "") : "";
      // The shorter third report moves the note but never the wall: the wall
      // sits at the cap from the second report. The first report's wall
      // (start + 400ms) and the third's (start + 300ms) both sit below the
      // cap, so resolving at the cap proves re-arm-each-time and
      // never-shorten: honoring only the first report or adopting every
      // report would both resolve early.
      expect(details).toContain("third");
      expect(details).toContain("wall capped at 600ms");
      expect(elapsed).toBeGreaterThanOrEqual(600);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("an acpx silent turn ends at the no-progress tier naming unprobeable", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a" },
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await turnWithTimeout(
        harness,
        {
          model: { id: "fake-host/lamp-mini-free" },
          cwd,
          prompt: "wait [[mode:hang]]",
          timeouts: { responseMs: 0, noProgressMs: 150, abortMs: 5_000 },
        },
        { graceMs: 50 },
      );
      expect(result.stop.kind).toBe("infra");
      expect(result.stop.kind === "infra" ? result.stop.cause : "").toBe(
        "timeout",
      );
      const details =
        result.stop.kind === "infra" ? (result.stop.details ?? "") : "";
      expect(details).toContain("no-progress timeout 150ms exceeded");
      expect(details).toContain("unprobeable");
    } finally {
      stub.cleanup();
    }
  }, 20_000);

  it("a probe reply after yield is ignored", async () => {
    const { harness, cleanup } = ompHarnessFor(YIELD_OMP);
    try {
      const started = Date.now();
      const result = await turnWithTimeout(
        harness,
        {
          model: { id: "local-host/lamp-mini-free" },
          cwd: os.tmpdir(),
          prompt: "yield",
          timeouts: { responseMs: 0, noProgressMs: 150, abortMs: 10_000 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      // The yield drops the pending reply wait, so the post-yield Silent
      // text is not consumed as the probe reply: the stop names the
      // probe-delivery note, never "reply Silent 60min". Without the drop the
      // Silent wait would hold the turn until the 2s yield grace expired.
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details:
          "no-progress timeout 150ms exceeded (probe: probe delivered, awaiting reply)",
      });
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      cleanup();
    }
  }, 20_000);

  it("a late extension after the turn ended is ignored", async () => {
    const root = makeTmp("wall-late-");
    try {
      let captured: TurnRequest["onDeadline"];
      const quick: Harness = {
        id: "quick",
        caps: async () => ({}) as never,
        turn: async (req: TurnRequest) => {
          captured = req.onDeadline;
          const onDeadline = req.onDeadline;
          const result: TurnResult = {
            stop: { kind: "done" },
            text: "ok",
            usage: {
              in: 0,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              out: 0,
              reasoningOut: 0,
            },
            model: { id: "fake-architect" },
          };
          setTimeout(
            () =>
              onDeadline?.({
                deadlineMs: Date.now() + 60_000,
                note: "late",
              }),
            50,
          );
          return result;
        },
      };
      const done = await turnWithTimeout(
        quick,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "quick",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
        },
        { graceMs: 50 },
      );
      expect(done.stop).toEqual({ kind: "done" });
      if (!captured) throw new Error("quick harness never saw onDeadline");
      // A late report must not re-arm the wall timer: without the
      // settled/ended guard this synchronous call arms a 60s wall timer.
      const realSetTimeout = globalThis.setTimeout;
      let armed = 0;
      globalThis.setTimeout = ((handler: () => void, timeout?: number) => {
        armed += 1;
        return realSetTimeout(handler, timeout);
      }) as typeof setTimeout;
      try {
        captured({ deadlineMs: Date.now() + 60_000, note: "late-sync" });
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      expect(armed).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 150));

      const hanging: Harness = {
        id: "hanging",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          setTimeout(
            () =>
              req.onDeadline?.({
                deadlineMs: Date.now() + 60_000,
                note: "late",
              }),
            200,
          );
          return new Promise<TurnResult>(() => {});
        },
      };
      const started = Date.now();
      const timedOut = await turnWithTimeout(
        hanging,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      expect(timedOut.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "abort timeout 100ms exceeded",
      });
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("a no-reply omp abort is re-dispatched once under the crash bound", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.scriptResult(
        {
          stop: {
            kind: "infra",
            cause: "timeout",
            details:
              "no-progress timeout 150ms exceeded (probe: probe delivered, no reply within 150ms)",
          },
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      });

      expect(result.reason).toBe("boundary");
      expect(sleeps).toEqual([DEFAULT_INFRA_RETRY_MS]);
      const implementTurns = harness.calls.filter((call) => {
        const identity = fakeTurnIdentity(call);
        return identity.slug === "alpha" && identity.step === "implement";
      });
      expect(implementTurns).toHaveLength(2);
      const records = await runtime.store.listRecords();
      const implementRecords = records.filter(
        (r) => r.slug === "alpha" && r.step === "implement",
      );
      expect(implementRecords.map((r) => r.stop)).toEqual([
        {
          kind: "infra",
          cause: "timeout",
          details:
            "no-progress timeout 150ms exceeded (probe: probe delivered, no reply within 150ms)",
        },
        { kind: "done" },
      ]);
      expect(records.some((r) => r.slug === "alpha" && r.step === "park")).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
