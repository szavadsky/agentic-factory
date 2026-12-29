import { describe, expect, it } from "bun:test";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

/** An implement turn on harness `a` with `b` as its fallback leg. */
async function twoLegs() {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb" }],
  });
  const run = () =>
    runAgentTurn(t.runtime, {
      target: resolveTurn(t.runtime, "implementer", "implementer"),
      cwd: t.repo.dir,
      meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
      vars: implementerVars,
      expectation: "any",
    });
  return { ...t, run };
}

describe("alias fallback tiers", () => {
  it("falls back across harnesses after a missing outcome survives repair", async () => {
    const t = await twoLegs();
    t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
    t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
    t.b.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "delivered after missing outcome",
        }),
      );
      return fakeTurnResult(req);
    });
    const result = await t.run();
    expect(t.a.calls).toHaveLength(2);
    expect(t.b.calls).toHaveLength(1);
    expect(t.b.calls[0]!.session).toBeUndefined();
    expect(result.outcome?.summary).toBe("delivered after missing outcome");
    expect(result.record.stop).toEqual({ kind: "done" });
    expect(result.record.repairFindingsResolved).toBe(true);
  });

  for (const repaired of [false, true]) {
    it(`does not fall back on a genuine failed outcome${repaired ? " a repaired turn delivers" : ""}`, async () => {
      const t = await twoLegs();
      if (repaired)
        t.a.script((req) => fakeTurnResult(req, { text: "nothing" }));
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ status: "failed", summary: "not done" }));
        return fakeTurnResult(req);
      });
      const result = await t.run();
      expect(t.b.calls).toHaveLength(0);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toBe("not done");
    });
  }
});
