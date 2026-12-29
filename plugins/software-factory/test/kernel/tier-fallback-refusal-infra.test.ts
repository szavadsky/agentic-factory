import { describe, expect, it } from "bun:test";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { latchFailedTier } from "../../src/kernel/tier-latch.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

const REFUSAL = {
  stop: { kind: "refusal", details: "reasoning_extraction" } as const,
};
const CRASH = { stop: { kind: "infra", cause: "crash" } as const };

const priorSession = (cwd: string): SessionRef => ({
  harness: "a",
  id: "prior-session",
  cwd,
  model: { id: "ma" },
  lastRequestStartedAt: new Date(0).toISOString(),
  retentionTier: "short",
  compacted: false,
});

/** A crashed turn that never established a session, as a real adapter reports one. */
function dropSessionOnInfra(harness: FakeHarness): void {
  const turn = harness.turn.bind(harness);
  harness.turn = async (req) => {
    const result = await turn(req);
    return result.stop.kind === "infra"
      ? { ...result, session: undefined }
      : result;
  };
}

/** A two-leg chain on one harness whose last leg another turn latched. */
async function latchedLastLegTurn(
  script: (a: FakeHarness) => void,
): Promise<{ kind: string | undefined; calls: number }> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ model: "ma2" }],
  });
  try {
    const target = resolveTurn(t.runtime, "implementer", "implementer");
    latchFailedTier(t.runtime, target.tiers[1]!);
    dropSessionOnInfra(t.a);
    script(t.a);
    const result = await runAgentTurn(t.runtime, {
      target,
      cwd: t.repo.dir,
      meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
      vars: implementerVars,
      expectation: "any" as const,
      session: priorSession(t.repo.dir),
    });
    return { kind: result.record.stop?.kind, calls: t.a.calls.length };
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

describe("latched last leg after a refused leg", () => {
  it("parks when the refusal's fresh retry ends infra", async () => {
    const turn = await latchedLastLegTurn((a) => {
      a.scriptResult(REFUSAL);
      a.scriptResult(CRASH);
    });

    expect(turn).toEqual({ kind: "infra", calls: 2 });
  });

  it("ends on the retry's delivery when the refusal's fresh retry succeeds", async () => {
    const turn = await latchedLastLegTurn((a) => {
      a.scriptResult(REFUSAL);
      a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on retry",
          }),
        );
        return fakeTurnResult(req);
      });
    });

    expect(turn).toEqual({ kind: "done", calls: 2 });
  });

  it("still calls the latched last leg after a plain infra stop", async () => {
    const turn = await latchedLastLegTurn((a) => {
      a.scriptResult(CRASH);
      a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on last leg",
          }),
        );
        return fakeTurnResult(req);
      });
    });

    expect(turn).toEqual({ kind: "done", calls: 2 });
  });
});
