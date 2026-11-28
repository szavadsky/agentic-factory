import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Repo } from "../../src/core/git/repo.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runWithFallbacks } from "../../src/harness/fallback.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import type {
  TurnAttempt,
  TurnResult,
  Usage,
} from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { pricedRecord } from "../../src/kernel/pricing.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  GoalPaths,
  KernelRuntime,
  ProcessConfig,
  RepoConfig,
  RunConfig,
} from "../../src/kernel/types.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

function makeRuntime(
  root: string,
  harness: OmpHarness | FakeHarness,
): KernelRuntime {
  const processCfg: ProcessConfig = {
    taskTypes: {},
    flows: {},
    boundary: TEST_BOUNDARY,
    architecture: TEST_ARCHITECTURE,
    reminders: 0,
  };
  const repo: RepoConfig = {
    baseBranch: "main",
    artifactRoot: ".factory/artifacts",
    setup: [],
    gates: [],
  };
  const run: RunConfig = {
    aliases: {
      architect: {
        harness: harness.id,
        model: "fake-architect",
        timeouts: { idleMs: 0, wallMs: 80 },
      },
    },
    limits: {
      concurrency: { overall: 1, perSubscription: {}, perModel: {} },
      iterations: 1,
      planCheckRounds: 2,
    },
    sessions: { dir: "", keepRuns: 1, retention: "short" },
    records: { dir: "" },
  };
  const recordsDir = path.join(root, ".records", "goal");
  const paths: GoalPaths = {
    repoRoot: root,
    goalDir: path.join(root, "goal"),
    goalCheckout: root,
    integrationBranch: "factory/g",
    worktreeRoot: root,
    sessionsDir: path.join(root, "sessions"),
    recordsRoot: path.join(root, ".records"),
    recordsDir,
    artifacts: { backend: "folder", root },
  };
  const repoInstance = new Repo({ mainRoot: root, worktreeRoot: root });
  return {
    paths,
    configs: { repo, process: processCfg, run },
    repo: repoInstance,
    repos: [repoInstance],
    repoPaths: [paths],
    store: createFolderStore(
      path.join(root, "goal"),
      undefined,
      {},
      undefined,
      recordsDir,
    ),
    harnesses: new Map([[harness.id, harness]]),
    prompts: loadPrompts(processCfg, root, {}),
    limits: {
      flows: {},
      iterations: 1,
      concurrency: { overall: 1, perSubscription: {}, perModel: {} },
      planCheckRounds: 2,
    },
    exhaustedPools: new Map(),
    priceSource: {
      cachePath: path.join(root, "price-cache.json"),
      fetchModels: async () => {
        throw new Error("price fetch disabled in tests");
      },
    },
  };
}

const ARCH_VARS = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers: "none",
};

describe("wall-bounded streamed usage and attempts", () => {
  it("records streamed usage and ignores late updates after the wall bound fires", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-usage-"));
    const fake = new FakeHarness({ id: "fake" });
    const runtime = makeRuntime(root, fake);
    await runtime.store.ensureLayout();
    try {
      fake.script(async (req, ctx) => {
        ctx.streamUsage({ in: 40, out: 10 });
        ctx.streamUsage({ in: 90, out: 35, costUsd: 0.05 });
        setTimeout(() => {
          ctx.streamUsage({ in: 999, out: 999, costUsd: 9.99 });
        }, 120);
        return await new Promise<TurnResult>(() => {});
      });

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: ARCH_VARS,
        expectation: "architect",
      });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(result.record.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "wall clock 80ms exceeded",
      });
      expect(result.record.usage?.in).toBe(90);
      expect(result.record.usage?.out).toBe(35);
      expect(result.record.usage?.costUsd).toBe(0.05);
      expect(result.record.attempts).toEqual([
        {
          harness: "fake",
          model: { id: "fake-architect" },
          stop: {
            kind: "infra",
            cause: "timeout",
            details: "wall clock 80ms exceeded",
          },
          usage: {
            in: 90,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            out: 35,
            reasoningOut: 0,
            costUsd: 0.05,
            harnessCostUsd: 0.05,
          },
        },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps streamed attempts even when the active attempt hangs before streaming usage", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-attempts-"));
    const fake = new FakeHarness({ id: "fake" });
    const runtime = makeRuntime(root, fake);
    await runtime.store.ensureLayout();
    try {
      fake.script((req, ctx) => {
        ctx.streamAttempt({
          model: req.model,
          stop: { kind: "infra", cause: "rate", details: "429" },
          usage: { in: 50, out: 15, costUsd: 0.02 },
        });
        return new Promise<TurnResult>(() => {});
      });

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: ARCH_VARS,
        expectation: "architect",
      });

      expect(result.record.usage?.in).toBe(0);
      expect(result.record.attempts).toHaveLength(1);
      expect(result.record.attempts?.[0]).toMatchObject({
        harness: "fake",
        stop: { kind: "infra", cause: "rate", details: "429" },
        usage: { in: 50, out: 15, costUsd: 0.02 },
      });
      const priced = pricedRecord(result.record, {});
      expect(priced.usage.in).toBe(50);
      expect(priced.usage.out).toBe(15);
      expect(priced.usage.costUsd).toBeCloseTo(0.02, 10);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the final TurnResult when the turn completes before the wall bound", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-normal-"));
    const fake = new FakeHarness({ id: "fake" });
    const runtime = makeRuntime(root, fake);
    await runtime.store.ensureLayout();
    try {
      fake.script((req, ctx) => {
        ctx.streamUsage({ in: 10, out: 5 });
        ctx.writeOutcome({
          status: "done",
          summary: "completed",
          decision: "done",
        });
        const planPath = path.join(root, "plan.md");
        fs.writeFileSync(planPath, "plan", "utf8");
        return fakeTurnResult(req, { usage: { in: 75, out: 25 } });
      });

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...ARCH_VARS, plan_path: path.join(root, "plan.md") },
        expectation: "architect",
        timeouts: { idleMs: 0, wallMs: 5_000 },
      });

      expect(result.record.stop).toEqual({ kind: "done" });
      expect(result.record.usage?.in).toBe(75);
      expect(result.record.usage?.out).toBe(25);
      expect(result.record.attempts).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records omp streamed message_end usage when killed at the kernel wall bound", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-omp-"));
    const binary = path.join(root, "fake-omp.js");
    // Child emits one message_end with usage, then ignores abort so the kernel
    // wall bound fires before OmpHarness.turn returns. The bound is generous so
    // a loaded spawn still streams its usage before it fires.
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env bun
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input: 60, output: 20, cacheRead: 5, cacheWrite: 0, reasoningTokens: 4, cost: { total: 0.04 } },
        stopReason: "toolUse"
      }
    }) + "\\n");
  } else if (frame.type !== "abort") {
    process.stdout.write(JSON.stringify({
      id: frame.id, type: "response", command: frame.type, success: true,
      data: { tokens: { input: 0, output: 0 }, cost: 0 },
    }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(root, "sessions"),
      readyTimeoutMs: 5_000,
    });
    const runtime = makeRuntime(root, harness);
    await runtime.store.ensureLayout();
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: ARCH_VARS,
        expectation: "architect",
        timeouts: { idleMs: 0, wallMs: 3_000 },
      });

      expect(result.record.stop?.kind).toBe("infra");
      if (result.record.stop?.kind === "infra") {
        expect(result.record.stop.cause).toBe("timeout");
      }
      expect(result.record.usage?.in).toBe(60);
      expect(result.record.usage?.out).toBe(16);
      expect(result.record.usage?.reasoningOut).toBe(4);
      expect(result.record.usage?.cacheRead).toBe(5);
      expect(result.record.usage?.costUsd).toBe(0.04);
      expect(result.record.attempts).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("streams completed attempts from runWithFallbacks and usage updates from AcpxTranscriptParser", async () => {
    const streamedAttempts: TurnAttempt[] = [];
    let calls = 0;
    await runWithFallbacks({
      primary: { id: "model-a" },
      fallbacks: [{ id: "model-b" }],
      retry: { retries: 0 },
      sleep: async () => {},
      onAttempt: (attempt) => streamedAttempts.push(attempt),
      run: async (model) => {
        calls += 1;
        if (calls === 1) {
          return {
            stop: { kind: "infra", cause: "crash" },
            usage: {
              in: 12,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              out: 3,
              reasoningOut: 0,
            },
            value: null,
          };
        }
        return {
          stop: { kind: "done" },
          usage: {
            in: 20,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            out: 5,
            reasoningOut: 0,
          },
          value: model,
        };
      },
    });
    expect(streamedAttempts).toHaveLength(2);
    expect(streamedAttempts[0]?.model).toEqual({ id: "model-a" });
    expect(streamedAttempts[1]?.model).toEqual({ id: "model-b" });

    const seenUsage: Usage[] = [];
    const parser = new AcpxTranscriptParser(undefined, (u) =>
      seenUsage.push(u),
    );
    parser.feedLine(
      JSON.stringify({ id: "p1", method: "session/prompt", params: {} }),
    );
    parser.feedLine(
      JSON.stringify({
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "usage_update",
            cost: { currency: "USD", amount: 0.02 },
          },
        },
      }),
    );
    parser.feedLine(
      JSON.stringify({
        id: "p1",
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 30, outputTokens: 8 },
        },
      }),
    );
    expect(seenUsage).toHaveLength(2);
    expect(seenUsage[0]?.costUsd).toBe(0.02);
    expect(seenUsage[1]?.in).toBe(30);
    expect(seenUsage[1]?.out).toBe(8);
    expect(seenUsage[1]?.costUsd).toBe(0.02);
  });
});
