import { describe, expect, it } from "bun:test";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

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
  registerAliasFallbackTiersPart17();

  registerAliasFallbackTiersPart18();

  registerAliasFallbackTiersPart19();
});
