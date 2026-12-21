import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import {
  BASE_ALIASES,
  implementerVars,
  tierRuntime,
} from "./tier-fallback-helpers.js";

function priorSession(harness: string, cwd: string, model: string): SessionRef {
  return {
    harness,
    id: "prior-session",
    cwd,
    model: { id: model },
    lastRequestStartedAt: new Date(0).toISOString(),
    retentionTier: "short",
    compacted: false,
  };
}

function quota() {
  return { stop: { kind: "infra", cause: "quota" } as const };
}

/** Latch a pool as if it answered quota a moment ago. */
function latchPool(runtime: KernelRuntime, pool: string): void {
  runtime.exhaustedPools.set(pool, { resetAt: Date.now() + 60_000 });
}

function registerAliasFallbackTiersPart1(): void {
  it("falls back across harnesses with each tier's own effort and opaque config", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      effort: "low",
      fallbacks: [{ harness: "b", model: "mb", effort: "high" }],
    });
    try {
      t.a.scriptResult(quota());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on b" }));
        return fakeTurnResult(req);
      });
      t.runtime.configs.run.harnesses = {
        b: {
          acpx: { agent: "b-agent", raw: true },
          compaction: {
            enabled: false,
            reason: "the test harness runs no compaction command",
          },
        },
      };

      const result = await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]!.model).toEqual({ id: "ma", effort: "low" });
      expect(t.a.calls[0]!.effort).toBe("low");
      expect(t.a.calls[0]!.opaque).toBeUndefined();
      // The kernel walks the tiers; the adapter sees one model, no chain.
      expect(t.a.calls[0]!.fallbacks).toBeUndefined();
      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]!.model).toEqual({ id: "mb", effort: "high" });
      expect(t.b.calls[0]!.effort).toBe("high");
      expect(t.b.calls[0]!.opaque).toEqual({ agent: "b-agent", raw: true });
      expect(result.record.model).toEqual({ id: "mb", effort: "high" });
      expect(
        result.record.attempts?.map((attempt) => [
          attempt.harness,
          attempt.model.id,
          attempt.stop.kind,
        ]),
      ).toEqual([
        ["a", "ma", "infra"],
        ["b", "mb", "done"],
      ]);
      expect(result.outcome?.status).toBe("done");
      expect(t.runtime.exhaustedPools.has("a+ma")).toBe(true);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart2(): void {
  it("skips exhausted pools on subsequent turns", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      latchPool(t.runtime, "a+ma");
      t.b.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on b" }));
        return fakeTurnResult(req);
      });

      const target = resolveTurn(t.runtime, "implementer", "implementer");
      expect(target.harness.id).toBe("b");
      expect(target.model).toEqual({ id: "mb" });
      expect(target.tierOffset).toBe(1);
      expect(target.tiers).toHaveLength(1);

      const result = await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(t.a.calls).toHaveLength(0);
      expect(t.b.calls).toHaveLength(1);
      expect(result.outcome?.status).toBe("done");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart3(): void {
  it("keeps the session on a same-harness fallback", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }],
    });
    try {
      t.a.scriptResult(quota());
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on ma2" }));
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        session: priorSession("a", t.repo.dir, "ma"),
      });

      expect(t.a.calls).toHaveLength(2);
      expect(t.a.calls[0]!.model).toEqual({ id: "ma" });
      expect(t.a.calls[1]!.model).toEqual({ id: "ma2" });
      expect(t.a.calls[1]!.session?.id).toBe("prior-session");
      expect(result.record.model).toEqual({ id: "ma2" });
      expect(result.outcome?.status).toBe("done");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart4(): void {
  it("drops the session when the fallback leaves the harness", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(quota());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on b" }));
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        session: priorSession("a", t.repo.dir, "ma"),
      });

      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]!.session?.id).toBe("prior-session");
      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]!.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart5(): void {
  it("carries the session across a declared portability edge", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "ma" }],
    });
    try {
      t.a.scriptResult(quota());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on b" }));
        return fakeTurnResult(req);
      });
      t.runtime.configs.run.portability = [{ from: "a", to: "b" }];

      await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        session: priorSession("a", t.repo.dir, "ma"),
      });

      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]?.session?.id).toBe("prior-session");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart6(): void {
  it("returns the last infra stop when every tier fails and latches the primary for the launch", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const timeoutStop = {
        stop: { kind: "infra", cause: "timeout" } as const,
      };
      t.a.scriptResult(timeoutStop);
      t.b.scriptResult(timeoutStop);
      t.b.scriptResult(timeoutStop);

      const spec = {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
      };
      const first = await runAgentTurn(t.runtime, spec);
      expect(first.record.stop).toEqual({ kind: "infra", cause: "timeout" });
      expect(t.runtime.exhaustedPools.size).toBe(0);

      // Non-quota primary failure latches for the launch: the next turn starts on fallback.
      const second = await runAgentTurn(t.runtime, {
        ...spec,
        target: resolveTurn(t.runtime, "implementer", "implementer"),
      });
      expect(second.record.stop).toEqual({ kind: "infra", cause: "timeout" });
      expect(t.a.calls).toHaveLength(1);
      expect(t.b.calls).toHaveLength(2);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart7(): void {
  it("latches primary for the launch and starts next turn on fallback after timeout, rate or crash", async () => {
    for (const cause of ["timeout", "rate", "crash"] as const) {
      const t = await tierRuntime({
        harness: "a",
        model: "ma",
        fallbacks: [{ harness: "b", model: "mb" }],
      });
      try {
        t.a.scriptResult({ stop: { kind: "infra", cause } });
        t.b.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "fallback delivered" }));
          return fakeTurnResult(req);
        });

        const spec = {
          target: resolveTurn(t.runtime, "implementer", "implementer"),
          cwd: t.repo.dir,
          meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
          vars: implementerVars,
          expectation: "any" as const,
        };
        const first = await runAgentTurn(t.runtime, spec);
        expect(first.outcome?.status).toBe("done");
        expect(t.runtime.exhaustedPools.size).toBe(0);

        // Next turn in this launch starts at the fallback harness/model.
        const targetNext = resolveTurn(t.runtime, "implementer", "implementer");
        expect(targetNext.harness.id).toBe("b");
        expect(targetNext.model).toEqual({ id: "mb" });
        expect(targetNext.tierOffset).toBe(1);
      } finally {
        cleanupFlowRepo(t.repo);
      }
    }
  });
}

function registerAliasFallbackTiersPart8(): void {
  it("latches a shared pool on the first quota stop and makes its fallback call no one", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        ...BASE_ALIASES,
        alias1: {
          harness: "a",
          model: "ma",
          subscription: "pool-shared",
          fallbacks: [{ harness: "b", model: "mb", sharesPool: true }],
        },
        alias2: {
          harness: "a",
          model: "ma2",
          subscription: "pool-shared",
          fallbacks: [{ harness: "b", model: "mb2", sharesPool: true }],
        },
      },
    });
    try {
      const a = new FakeHarness({ id: "a" });
      const b = new FakeHarness({ id: "b" });
      const runtime = await makeRuntime(repo, goal, { a, b });

      a.scriptResult(quota());

      const spec = {
        target: resolveTurn(runtime, "implementer", "implementer", "alias1"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
      };
      const res = await runAgentTurn(runtime, spec);
      expect(res.record.stop).toEqual({ kind: "infra", cause: "quota" });
      expect(runtime.exhaustedPools.has("pool-shared")).toBe(true);
      // The fallback draws on the same pool the quota stop just latched.
      expect(b.calls).toHaveLength(0);

      // alias2's literal fallback shares pool-shared, so the exhausted pool
      // leaves it with no live tier: nothing is called on the dead pool.
      const target2 = resolveTurn(
        runtime,
        "implementer",
        "implementer",
        "alias2",
      );
      expect(target2.tiers).toEqual([]);
      expect(target2.unavailable).toContain('alias "alias2"');
      expect(target2.unavailable).toContain("pool-shared resets at");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerAliasFallbackTiersPart16(): void {
  it("stops an architect ladder on the first Pool-A quota stop and keeps that result", async () => {
    const t = await tierRuntime(
      { harness: "a", model: "ma-impl" },
      {
        architect: {
          harness: "a",
          model: "ma-flagship",
          subscription: "pool-a",
          fallbacks: [
            { model: "ma-lite", sharesPool: true },
            { harness: "b", model: "mb-flagship", sharesPool: true },
          ],
        },
      },
    );
    try {
      t.a.scriptResult(quota());
      const result = await runAgentTurn(t.runtime, {
        // The architect alias's ladder; the implementer prompt renders in this
        // fixture and the prompt is not what the test is about.
        target: resolveTurn(t.runtime, "implementer", "architect"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "architect", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      // The first tier's quota stop decides for the pool: Lite and the
      // second harness' flagship tier make no call, and the quota result survives.
      expect(result.record.stop).toEqual({ kind: "infra", cause: "quota" });
      expect(
        result.record.attempts?.map((attempt) => attempt.model.id),
      ).toEqual(["ma-flagship"]);
      expect(t.a.calls.map((call) => call.model.id)).toEqual(["ma-flagship"]);
      expect(t.b.calls).toHaveLength(0);
      expect(t.runtime.exhaustedPools.has("pool-a")).toBe(true);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart17(): void {
  it("falls back across harnesses after a missing outcome survives repair", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
      t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "delivered after missing outcome" }),
        );
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(t.a.calls).toHaveLength(2);
      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]!.session).toBeUndefined();
      expect(result.outcome?.summary).toBe("delivered after missing outcome");
      expect(result.record.stop).toEqual({ kind: "done" });
      expect(result.record.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart18(): void {
  it("does not fall back on a genuine agent-delivered failed outcome", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            status: "failed",
            summary: "attempted, did not complete",
          }),
        );
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(t.b.calls).toHaveLength(0);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toBe("attempted, did not complete");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAliasFallbackTiersPart19(): void {
  it("does not fall back when a repaired turn delivers a genuine failed outcome", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ status: "failed", summary: "repaired report" }),
        );
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(t.b.calls).toHaveLength(0);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toBe("repaired report");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

describe("alias fallback tiers", () => {
  registerAliasFallbackTiersPart1();

  registerAliasFallbackTiersPart2();

  registerAliasFallbackTiersPart3();

  registerAliasFallbackTiersPart4();

  registerAliasFallbackTiersPart5();

  registerAliasFallbackTiersPart6();

  registerAliasFallbackTiersPart7();

  registerAliasFallbackTiersPart8();

  registerAliasFallbackTiersPart16();

  registerAliasFallbackTiersPart17();

  registerAliasFallbackTiersPart18();

  registerAliasFallbackTiersPart19();
});
