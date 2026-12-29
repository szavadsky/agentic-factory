import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { latchFailedTier } from "../../src/kernel/tier-latch.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, runTaskSteps, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

/** A provider refusal: content-specific, so the leg itself is not at fault. */
function refusal(details = "reasoning_extraction") {
  return { stop: { kind: "refusal", details } as const };
}

function registerRefusalFallbackPart1(): void {
  it("continues on the next leg after a refusal, keeps both attempts and leaves the leg live", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(refusal());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on b",
            changeSummary: "add task file",
          }),
        );
        return fakeTurnResult(req);
      });
      const spec = {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
      };

      const delivered = await runAgentTurn(t.runtime, spec);

      // The flow parks a refusal stop; a done stop with an outcome advances.
      expect(delivered.record.stop).toEqual({ kind: "done" });
      expect(delivered.outcome?.ending).toEqual({ ending: "integrate" });
      expect(delivered.record.model).toEqual({ id: "mb" });
      expect(
        delivered.record.attempts?.map((attempt) => [
          attempt.harness,
          attempt.model.id,
          attempt.stop.kind,
        ]),
      ).toEqual([
        ["a", "ma", "refusal"],
        ["b", "mb", "done"],
      ]);

      // A refusal is content-specific, not leg death: nothing latched, so the
      // next turn starts on the primary again.
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
      const next = resolveTurn(t.runtime, "implementer", "implementer");
      expect(next.harness.id).toBe("a");
      expect(next.tierOffset).toBe(0);

      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on a next turn",
          }),
        );
        return fakeTurnResult(req);
      });
      const again = await runAgentTurn(t.runtime, {
        ...spec,
        target: next,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
      });

      expect(again.record.stop).toEqual({ kind: "done" });
      expect(t.a.calls).toHaveLength(2);
      expect(t.b.calls).toHaveLength(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRefusalFallbackPart2(): void {
  it("parks the task refused when every leg refuses", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(refusal("no from a"));
      t.b.scriptResult(refusal("no from b"));
      const file = task("a");
      await writeTask(t.runtime, file);

      await runTaskSteps(t.runtime, file, ["implement"]);
      const state = derive(
        await t.runtime.store.listTasks(),
        await t.runtime.store.listRecords(),
        t.runtime.configs.process.flows,
      ).tasks.a;

      expect(state?.status).toBe("parked");
      expect(state?.cause).toEqual({ kind: "refused", detail: "no from b" });
      expect(t.a.calls).toHaveLength(1);
      expect(t.b.calls).toHaveLength(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRefusalFallbackPart3(): void {
  it("leaves the implement step unparked when only one leg refuses", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(refusal());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on b",
            changeSummary: "add task file",
          }),
        );
        return fakeTurnResult(req);
      });
      const file = task("a");
      await writeTask(t.runtime, file);

      await runTaskSteps(t.runtime, file, ["implement"]);
      const state = derive(
        await t.runtime.store.listTasks(),
        await t.runtime.store.listRecords(),
        t.runtime.configs.process.flows,
      ).tasks.a;

      expect(state?.status).not.toBe("parked");
      expect(state?.park).toBeUndefined();
      expect(state?.cause).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRefusalFallbackPart4(): void {
  it("keeps the operator stop file authoritative over a refusal fallback", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.script((req) => {
        fs.writeFileSync(path.join(t.runtime.paths.goalDir, "STOP"), "stop\n");
        return fakeTurnResult(req, refusal());
      });
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ ending: { ending: "integrate" }, summary: "must not run" }),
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
      expect(result.record.stop).toEqual(refusal().stop);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRefusalFallbackPart5(): void {
  it("advances only on refusal, not on another non-infra stop", async () => {
    const stops = [
      { kind: "cancelled" },
      { kind: "truncated", cause: "max-tokens" },
    ] as const;
    for (const stop of stops) {
      const t = await tierRuntime({
        harness: "a",
        model: "ma",
        fallbacks: [{ harness: "b", model: "mb" }],
      });
      try {
        t.a.scriptResult({ stop });
        t.b.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "must not run",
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
          repairTurns: 0,
        });

        expect(t.b.calls).toHaveLength(0);
        expect(result.record.stop).toEqual(stop);
      } finally {
        cleanupFlowRepo(t.repo);
      }
    }
  });
}

function registerRefusalDropsSession(): void {
  it("drops the session and falls back after the retry is refused", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }],
    });
    try {
      const session: SessionRef = {
        harness: "a",
        id: "prior-session",
        cwd: t.repo.dir,
        model: { id: "ma" },
        lastRequestStartedAt: new Date(0).toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      t.a.script((req) => {
        fs.writeFileSync(path.join(req.cwd, "edited.txt"), "edited\n");
        return fakeTurnResult(req, refusal());
      });
      t.a.scriptResult(refusal());
      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on ma2",
          }),
        );
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session,
      });

      expect(t.a.calls).toHaveLength(3);
      expect(t.a.calls[0]?.session?.id).toBe("prior-session");
      expect(t.a.calls[1]?.session).toBeUndefined();
      expect(t.a.calls[2]?.session).toBeUndefined();
      expect(t.a.calls[2]?.model).toEqual({ id: "ma2" });
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("drops the session on a portability-declared refusal fallback", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.runtime.configs.run.portability = [{ from: "a", to: "b" }];
      const session: SessionRef = {
        harness: "a",
        id: "prior-session",
        cwd: t.repo.dir,
        model: { id: "ma" },
        lastRequestStartedAt: new Date(0).toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      t.a.scriptResult(refusal());
      t.a.scriptResult(refusal());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on b",
            changeSummary: "add task file",
          }),
        );
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session,
      });

      expect(t.b.calls[0]?.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("keeps the session on a same-harness infra fallback", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }],
    });
    try {
      const session: SessionRef = {
        harness: "a",
        id: "prior-session",
        cwd: t.repo.dir,
        model: { id: "ma" },
        lastRequestStartedAt: new Date(0).toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      t.a.scriptResult({ stop: { kind: "infra", cause: "quota" } as const });
      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered after infra fallback",
          }),
        );
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target: resolveTurn(t.runtime, "implementer", "implementer"),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session,
      });

      expect(t.a.calls[1]?.session?.id).toBe("prior-session");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerLatchedSessionSkip(): void {
  const priorSession = (cwd: string): SessionRef => ({
    harness: "a",
    id: "prior-session",
    cwd,
    model: { id: "ma" },
    lastRequestStartedAt: new Date(0).toISOString(),
    retentionTier: "short",
    compacted: false,
  });

  it("still calls a latched same-harness leg when resuming its session after an infra stop", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }, { harness: "b", model: "mb" }],
    });
    try {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      latchFailedTier(t.runtime, target.tiers[1]!);
      t.a.scriptResult({ stop: { kind: "infra", cause: "quota" } as const });
      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on resumed leg",
          }),
        );
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session: priorSession(t.repo.dir),
      });

      expect(t.b.calls).toHaveLength(0);
      expect(t.a.calls).toHaveLength(2);
      expect(t.a.calls[1]?.session?.id).toBe("prior-session");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("skips a latched same-harness leg and moves to the next after a refusal dropped the session", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }, { harness: "b", model: "mb" }],
    });
    try {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      latchFailedTier(t.runtime, target.tiers[1]!);
      t.a.scriptResult(refusal());
      t.a.scriptResult(refusal());
      t.b.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered on b",
            changeSummary: "add task file",
          }),
        );
        return fakeTurnResult(req);
      });

      await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session: priorSession(t.repo.dir),
      });

      expect(t.a.calls).toHaveLength(2);
      expect(t.a.calls[0]?.session?.id).toBe("prior-session");
      expect(t.a.calls[1]?.session).toBeUndefined();
      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]?.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("parks on a refusal when the latched same-harness leg is the last", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ model: "ma2" }],
    });
    try {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      latchFailedTier(t.runtime, target.tiers[1]!);
      t.a.scriptResult(refusal());
      t.a.scriptResult(refusal());

      const result = await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any" as const,
        session: priorSession(t.repo.dir),
      });

      expect(t.a.calls).toHaveLength(2);
      expect(t.a.calls[0]?.session?.id).toBe("prior-session");
      expect(t.a.calls[1]?.session).toBeUndefined();
      expect(result.record.stop).toEqual(refusal().stop);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

describe("refusal fallback", () => {
  registerRefusalFallbackPart1();

  registerRefusalFallbackPart2();

  registerRefusalFallbackPart3();

  registerRefusalFallbackPart4();

  registerRefusalFallbackPart5();

  registerRefusalDropsSession();

  registerLatchedSessionSkip();
});
