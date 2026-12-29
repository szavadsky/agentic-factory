import { describe, expect, it } from "bun:test";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { compactSession, resolveTurn } from "../../src/kernel/flow-context.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

const unavailable = { stop: { kind: "infra", cause: "unavailable" } as const };

async function setup(
  fallbacks: { harness?: string; model: string }[] = [
    { harness: "b", model: "mb" },
  ],
) {
  const t = await tierRuntime({ harness: "a", model: "ma", fallbacks });
  t.b.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({ ending: { ending: "integrate" }, summary: "done on b" }),
    );
    return fakeTurnResult(req);
  });
  return t;
}

function compactedOnB(t: Setup): SessionRef {
  return {
    harness: "b",
    id: "prior-b",
    cwd: t.repo.dir,
    model: { id: "mb" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: true,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function turn(t: Setup, extra: Record<string, unknown> = {}) {
  return runAgentTurn(t.runtime, {
    target: resolveTurn(t.runtime, "implementer", "implementer"),
    cwd: t.repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
    settle: async (_record, delivered, live) => {
      const compacted =
        delivered && live ? await compactSession(t.runtime, live) : undefined;
      return compacted ? { session: compacted.session } : {};
    },
    ...extra,
  });
}

describe("fallback leg resumes its own compacted session", () => {
  it("turn 2 failing over to the leg turn 1 ended on resumes that leg's compacted session", async () => {
    const t = await setup();
    try {
      t.a.scriptResult(unavailable);
      const first = await turn(t);
      // Turn 1 ended on the fallback leg and still compacted its session.
      expect(first.record.model).toEqual({ id: "mb" });
      expect(t.b.compactions).toHaveLength(1);
      const ended = first.record.session!;
      expect(ended.harness).toBe("b");
      expect(ended.compacted).toBe(true);

      // Turn 2's primary cannot carry a "b" session, so the turn's prior
      // session is dropped for the primary and offered to each later leg.
      t.a.scriptResult(unavailable);
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "done again on b",
          }),
        );
        return fakeTurnResult(req);
      });
      await turn(t, { droppedSession: ended });

      expect(t.a.calls[1]!.session).toBeUndefined();
      expect(t.b.calls[1]!.session?.id).toBe(ended.id);
      expect(t.b.calls[1]!.session?.compacted).toBe(true);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("a prior session that does not belong to the landing leg stays dropped", async () => {
    const t = await setup();
    try {
      t.a.scriptResult(unavailable);
      const first = await turn(t);
      const ended = first.record.session!;

      t.a.scriptResult(unavailable);
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ ending: { ending: "integrate" }, summary: "done on b" }),
        );
        return fakeTurnResult(req);
      });
      await turn(t, {
        droppedSession: { ...ended, cwd: "/elsewhere" },
      });

      expect(t.b.calls[1]!.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("never hands a refused leg's prior session to the next leg", async () => {
    const t = await setup();
    try {
      t.a.scriptResult(unavailable);
      const first = await turn(t);
      const ended = first.record.session!;

      t.a.scriptResult({
        stop: { kind: "refusal", reason: "policy" } as never,
      });
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ ending: { ending: "integrate" }, summary: "done on b" }),
        );
        return fakeTurnResult(req);
      });
      await turn(t, { droppedSession: ended });

      expect(t.b.calls[1]!.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  for (const resumeAcrossModels of [true, false]) {
    it(`a same-harness model switch ${resumeAcrossModels ? "resumes" : "starts de novo"} when the harness ${resumeAcrossModels ? "can" : "cannot"} carry a session across models`, async () => {
      const t = await setup([{ harness: "b", model: "mb2" }]);
      try {
        const caps = await t.b.caps({ id: "mb" });
        t.b.caps = async () => ({ ...caps, resumeAcrossModels });
        const ended = compactedOnB(t);
        t.a.scriptResult(unavailable);
        await turn(t, { droppedSession: ended });

        expect(t.b.calls[0]!.model).toEqual({ id: "mb2" });
        if (resumeAcrossModels) {
          expect(t.b.calls[0]!.session?.id).toBe(ended.id);
        } else {
          expect(t.b.calls[0]!.session).toBeUndefined();
        }
      } finally {
        cleanupFlowRepo(t.repo);
      }
    });
  }

  it("offers the prior session to the leg it belongs to, not to an earlier fallback", async () => {
    const t = await setup([{ model: "ma2" }, { harness: "b", model: "mb" }]);
    try {
      t.a.scriptResult(unavailable);
      t.a.scriptResult(unavailable);
      const ended = compactedOnB(t);
      await turn(t, { droppedSession: ended });

      expect(t.a.calls.map((c) => c.model.id)).toEqual(["ma", "ma2"]);
      expect(t.a.calls[1]!.session?.harness).not.toBe("b");
      expect(t.a.calls[1]!.session?.id).not.toBe(ended.id);
      expect(t.b.calls[0]!.session?.id).toBe(ended.id);
      expect(t.b.calls[0]!.session?.compacted).toBe(true);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
});
