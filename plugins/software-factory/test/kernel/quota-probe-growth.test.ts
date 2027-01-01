import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import {
  latchQuotaStop,
  loadPoolResets,
  markPoolExhausted,
  quotaPoolsPath,
  quotaProbesPath,
  type PoolReset,
  settlePoolProbe,
  takePoolCall,
} from "../../src/kernel/quota-pools.js";
import { tempPoolPaths } from "../helpers/tmp.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  baseline_checks: "none",
  findings: "",
};

const TWO_POOL_ALIASES: FlowRepoOptions["aliases"] = {
  architect: { harness: "a", model: "ma-arch" },
  pm: { harness: "a", model: "ma-pm" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "a", model: "ma-steward" },
  implementer: {
    harness: "a",
    model: "ma",
    subscription: "pool-a",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  },
};

describe("pool probe growth", () => {
  const now = 1_000_000;

  it("grows probe waits from minutes to the pool interval and clears growth on a stated reset", () => {
    const run = {
      quota: {
        resetMinutes: 45,
        perSubscription: { "pool-a": 10 },
      },
    };
    const pools = new Map<string, PoolReset>();
    latchQuotaStop(pools, "pool-a", run, undefined, now);
    expect(pools.get("pool-a")).toEqual({
      resetAt: now + 60_000,
      probeStep: 0,
    });

    for (const [index, minutes] of [2, 4, 8, 10, 10].entries()) {
      const at = pools.get("pool-a")!.resetAt;
      const call = takePoolCall(pools, "pool-a", at);
      if (call.kind !== "probe") throw new Error("expected a probe");
      expect(call.claim.probeStep).toBe(index);
      settlePoolProbe(pools, "pool-a", call.claim, false, run, at);
      expect(pools.get("pool-a")).toEqual({
        resetAt: at + minutes * 60_000,
        probeStep: index + 1,
      });
    }

    const statedAt = pools.get("pool-a")!.resetAt;
    latchQuotaStop(pools, "pool-a", run, "Resets in 33m53s.", statedAt);
    const statedResetAt = statedAt + 33 * 60_000;
    expect(pools.get("pool-a")).toEqual({ resetAt: statedResetAt });
    const call = takePoolCall(pools, "pool-a", statedResetAt);
    if (call.kind !== "probe") throw new Error("expected a probe");
    expect(call.claim.probeStep).toBeUndefined();
    settlePoolProbe(pools, "pool-a", call.claim, false, run, statedResetAt);
    expect(pools.get("pool-a")).toEqual({
      resetAt: statedResetAt + 60_000,
      probeStep: 0,
    });
  });

  it("grows the wait when a probe answers quota again", () => {
    const pools = new Map<string, PoolReset>([
      ["pool-a", { resetAt: now - 1, probeStep: 0 }],
    ]);
    const run = {
      quota: {
        resetMinutes: 45,
        perSubscription: {},
      },
    };
    const call = takePoolCall(pools, "pool-a", now);
    if (call.kind !== "probe") throw new Error("expected a probe");
    latchQuotaStop(pools, "pool-a", run, undefined, now);
    expect(pools.get("pool-a")).toEqual({
      resetAt: now + 120_000,
      probeStep: 1,
    });
  });

  it("keeps probe growth across a relaunch and an inconclusive probe", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: TWO_POOL_ALIASES });
    try {
      const a1 = new FakeHarness({ id: "a" });
      const b1 = new FakeHarness({ id: "b" });
      const runtime1 = await makeRuntime(repo, goal, { a: a1, b: b1 });
      runtime1.configs.run.quota = { resetMinutes: 45, perSubscription: {} };
      a1.scriptResult({ stop: { kind: "infra", cause: "quota" } });
      b1.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "served on the fallback pool",
          }),
        );
        return fakeTurnResult(req);
      });

      const before = Date.now();
      const firstResult = await runAgentTurn(runtime1, {
        target: resolveTurn(runtime1, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      const after = Date.now();

      expect(firstResult.outcome?.ending).toEqual({ ending: "integrate" });
      const firstLatch = runtime1.exhaustedPools.get("pool-a")!;
      expect(firstLatch.probeStep).toBe(0);
      expect(firstLatch.resetAt).toBeGreaterThanOrEqual(before + 60_000);
      expect(firstLatch.resetAt).toBeLessThanOrEqual(after + 60_000);

      const stored = yaml.parse(
        fs.readFileSync(quotaPoolsPath(runtime1.paths), "utf8"),
      );
      expect(Object.keys(stored.pools["pool-a"])).toEqual(["resetAt"]);
      expect(Date.parse(stored.pools["pool-a"].resetAt)).toBe(
        firstLatch.resetAt,
      );
      const probes = yaml.parse(
        fs.readFileSync(quotaProbesPath(runtime1.paths), "utf8"),
      );
      expect(probes).toEqual({ probes: { "pool-a": { step: 0 } } });

      const a2 = new FakeHarness({ id: "a" });
      const b2 = new FakeHarness({ id: "b" });
      const runtime2 = await makeRuntime(repo, goal, { a: a2, b: b2 });
      runtime2.configs.run.quota = { resetMinutes: 45, perSubscription: {} };
      runtime2.exhaustedPools = await loadPoolResets(runtime2.paths);

      const loaded = runtime2.exhaustedPools.get("pool-a")!;
      expect(loaded.probeStep).toBe(0);
      expect(loaded.resetAt).toBe(firstLatch.resetAt);
      loaded.resetAt = Date.now() - 60_000;

      a2.scriptResult({ stop: { kind: "infra", cause: "crash" } });
      b2.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "served on the fallback pool after inconclusive probe",
          }),
        );
        return fakeTurnResult(req);
      });

      const probeBefore = Date.now();
      const probeResult = await runAgentTurn(runtime2, {
        target: resolveTurn(runtime2, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "b", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      const probeAfter = Date.now();

      expect(probeResult.outcome?.ending).toEqual({ ending: "integrate" });
      const secondLatch = runtime2.exhaustedPools.get("pool-a")!;
      expect(secondLatch.probeStep).toBe(1);
      expect(secondLatch.resetAt).toBeGreaterThanOrEqual(probeBefore + 120_000);
      expect(secondLatch.resetAt).toBeLessThanOrEqual(probeAfter + 120_000);
      expect((await loadPoolResets(runtime2.paths)).get("pool-a")).toEqual({
        resetAt: secondLatch.resetAt,
        probeStep: 1,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("merges two kernels' pool latches and probe growth", async () => {
    const paths = tempPoolPaths();
    try {
      const kernelA = new Map<
        string,
        { resetAt: number; probeStep?: number }
      >();
      const kernelB = new Map<
        string,
        { resetAt: number; probeStep?: number }
      >();
      const nowMs = Date.now();
      const poolA = nowMs + 60_000;
      const poolB = nowMs + 120_000;
      const first = markPoolExhausted({
        paths,
        pools: kernelA,
        pool: "pool-a",
        resetAt: poolA,
        probeStep: 0,
      });
      const second = markPoolExhausted({
        paths,
        pools: kernelB,
        pool: "pool-b",
        resetAt: poolB,
        probeStep: 1,
      });
      await Promise.all([first, second]);

      const stored = yaml.parse(fs.readFileSync(quotaPoolsPath(paths), "utf8"));
      expect(Object.keys(stored.pools).sort()).toEqual(["pool-a", "pool-b"]);
      expect(Object.keys(stored.pools["pool-a"])).toEqual(["resetAt"]);
      expect(Object.keys(stored.pools["pool-b"])).toEqual(["resetAt"]);
      expect(Date.parse(stored.pools["pool-a"].resetAt)).toBe(poolA);
      expect(Date.parse(stored.pools["pool-b"].resetAt)).toBe(poolB);

      const probesStored = yaml.parse(
        fs.readFileSync(quotaProbesPath(paths), "utf8"),
      );
      expect(probesStored.probes).toEqual({
        "pool-a": { step: 0 },
        "pool-b": { step: 1 },
      });

      const resets = await loadPoolResets(paths);
      expect(resets.get("pool-a")).toEqual({ resetAt: poolA, probeStep: 0 });
      expect(resets.get("pool-b")).toEqual({ resetAt: poolB, probeStep: 1 });
    } finally {
      removeTreeSync(paths.sessionsDir);
    }
  });
});
