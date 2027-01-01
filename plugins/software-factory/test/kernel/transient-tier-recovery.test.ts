import { describe, expect, it } from "bun:test";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { settlePoolProbe, takePoolCall } from "../../src/kernel/quota-pools.js";
import {
  latchFailedTier,
  settleTierProbe,
  takeTierCall,
  tierFailed,
  tierLatchState,
  tierProbeOutcome,
} from "../../src/kernel/tier-latch.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { outcome } from "./test-env.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

const PRIMARY = {
  harness: "a",
  model: "ma",
  effort: "deep",
  fallbacks: [{ harness: "b", model: "mb" }],
};
const SAME_LEG_B = {
  harness: "a",
  model: "ma",
  effort: "deep",
  fallbacks: [{ harness: "b", model: "mb-other" }],
};
const OTHER_EFFORT = {
  harness: "a",
  model: "ma",
  effort: "dim",
  fallbacks: [{ harness: "b", model: "mb" }],
};

// A non-default configured interval (1 h, not the 5 s default or the old fixed 5 min).
const INFRA_RETRY_SECONDS = 3600;
const INFRA_RETRY_MS = INFRA_RETRY_SECONDS * 1_000;

function succeeds(summary: string) {
  return (req: TurnRequest, ctx: { writeOutcome(v: unknown): void }) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary,
        changeSummary: summary,
      }),
    );
    return fakeTurnResult(req);
  };
}

function infraFailure(cause: "network" | "rate") {
  return {
    stop: { kind: "infra", cause, details: `${cause} down` } as const,
  };
}

async function recoveryRuntime() {
  return tierRuntime(
    PRIMARY,
    {
      "implementer-b": SAME_LEG_B,
      qa: OTHER_EFFORT,
    },
    { infraRetrySeconds: INFRA_RETRY_SECONDS },
  );
}

function specFor(
  t: Awaited<ReturnType<typeof recoveryRuntime>>,
  round: number,
  alias = "implementer",
) {
  return {
    target: resolveTurn(t.runtime, alias, alias),
    cwd: t.repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round },
    vars: implementerVars,
    expectation: "any" as const,
  };
}

/** Simulates the cooldown elapsing without moving the wall clock. */
function makeDue(runtime: KernelRuntime): void {
  for (const stored of runtime.failedTiers?.values() ?? []) {
    stored.resetAt = Date.now() - 1;
    delete stored.probing;
  }
}

/** The primary leg identity, independent of what resolution currently selects. */
function primaryLeg(t: Awaited<ReturnType<typeof recoveryRuntime>>) {
  return { harness: t.a, model: { id: "ma" }, effort: "deep" as const };
}

function registerLatchMechanics(): void {
  it("cools a failed leg, admits exactly one due probe, and restores every alias on served", async () => {
    const t = await recoveryRuntime();
    try {
      const now = Date.now();
      const primary = resolveTurn(t.runtime, "implementer", "implementer")
        .tiers[0]!;
      latchFailedTier(t.runtime, primary, now);
      expect(tierLatchState(t.runtime, primary, now)).toBe("cooling");
      expect(tierFailed(t.runtime, primary, now + INFRA_RETRY_MS - 1)).toBe(
        true,
      );
      expect(
        takeTierCall(t.runtime, primary, now + INFRA_RETRY_MS - 1).kind,
      ).toBe("latched");

      const dueAt = now + INFRA_RETRY_MS;
      expect(tierLatchState(t.runtime, primary, dueAt)).toBe("due");
      const probe = takeTierCall(t.runtime, primary, dueAt);
      expect(probe.kind).toBe("probe");
      // A concurrent claim sees the probe in flight, never a second probe.
      expect(takeTierCall(t.runtime, primary, dueAt).kind).toBe("latched");
      expect(
        resolveTurn(t.runtime, "implementer", "implementer").harness.id,
      ).toBe("b");

      if (probe.kind !== "probe") throw new Error("expected a probe");
      expect(
        settleTierProbe(t.runtime, primary, probe.claim, "served", dueAt),
      ).toBe(true);
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
      // The leg is shared, so both aliases prefer it again in the same launch.
      expect(
        resolveTurn(t.runtime, "implementer", "implementer").harness.id,
      ).toBe("a");
      expect(
        resolveTurn(t.runtime, "implementer-b", "implementer-b").harness.id,
      ).toBe("a");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("re-cools on a failed probe and leaves a cancelled probe due for the next caller", async () => {
    const t = await recoveryRuntime();
    try {
      const now = Date.now();
      const primary = resolveTurn(t.runtime, "implementer", "implementer")
        .tiers[0]!;
      latchFailedTier(t.runtime, primary, now);
      const dueAt = now + INFRA_RETRY_MS;
      const failedProbe = takeTierCall(t.runtime, primary, dueAt);
      if (failedProbe.kind !== "probe") throw new Error("expected a probe");
      // A concurrent claim sees the probe in flight, never a second probe.
      expect(takeTierCall(t.runtime, primary, dueAt).kind).toBe("latched");
      settleTierProbe(t.runtime, primary, failedProbe.claim, "failed", dueAt);
      expect(
        tierLatchState(t.runtime, primary, dueAt + INFRA_RETRY_MS - 1),
      ).toBe("cooling");
      expect(
        takeTierCall(t.runtime, primary, dueAt + INFRA_RETRY_MS - 1).kind,
      ).toBe("latched");

      const retryAt = dueAt + INFRA_RETRY_MS;
      const cancelledProbe = takeTierCall(t.runtime, primary, retryAt);
      if (cancelledProbe.kind !== "probe") throw new Error("expected a probe");
      // Exactly one claimant gets the probe at retryAt.
      expect(takeTierCall(t.runtime, primary, retryAt).kind).toBe("latched");
      settleTierProbe(
        t.runtime,
        primary,
        cancelledProbe.claim,
        tierProbeOutcome({ kind: "cancelled" }),
        retryAt,
      );
      // Inconclusive releases the claim instead of stranding it probing.
      expect(tierLatchState(t.runtime, primary, retryAt)).toBe("due");
      expect(takeTierCall(t.runtime, primary, retryAt).kind).toBe("probe");

      expect(tierProbeOutcome({ kind: "done" })).toBe("served");
      expect(tierProbeOutcome({ kind: "refusal" })).toBe("served");
      expect(tierProbeOutcome({ kind: "infra", cause: "quota" })).toBe(
        "served",
      );
      expect(tierProbeOutcome({ kind: "infra", cause: "network" })).toBe(
        "failed",
      );
      expect(tierProbeOutcome({ kind: "infra", cause: "unavailable" })).toBe(
        "inconclusive",
      );
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("never drops a newer latch when an abandoned probe settles late", async () => {
    const t = await recoveryRuntime();
    try {
      const now = Date.now();
      const primary = resolveTurn(t.runtime, "implementer", "implementer")
        .tiers[0]!;
      latchFailedTier(t.runtime, primary, now);
      const dueAt = now + INFRA_RETRY_MS;
      const probe = takeTierCall(t.runtime, primary, dueAt);
      if (probe.kind !== "probe") throw new Error("expected a probe");
      latchFailedTier(t.runtime, primary, dueAt);
      expect(
        settleTierProbe(t.runtime, primary, probe.claim, "served", dueAt),
      ).toBe(false);
      expect(tierLatchState(t.runtime, primary, dueAt)).toBe("cooling");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("recovers one effort without clearing another effort on the same model", async () => {
    const t = await recoveryRuntime();
    try {
      const now = Date.now();
      const deep = resolveTurn(t.runtime, "implementer", "implementer")
        .tiers[0]!;
      const dim = resolveTurn(t.runtime, "qa", "qa").tiers[0]!;
      latchFailedTier(t.runtime, deep, now);
      latchFailedTier(t.runtime, dim, now + 1_000);
      const dueAt = now + INFRA_RETRY_MS + 1;
      const probe = takeTierCall(t.runtime, deep, dueAt);
      if (probe.kind !== "probe") throw new Error("expected a probe");
      settleTierProbe(t.runtime, deep, probe.claim, "served", dueAt);
      expect(
        resolveTurn(t.runtime, "implementer", "implementer").harness.id,
      ).toBe("a");
      expect(tierLatchState(t.runtime, dim, dueAt)).toBe("cooling");
      expect(resolveTurn(t.runtime, "qa", "qa").harness.id).toBe("b");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerTurnRecovery(): void {
  it("cools after a transient failure, then a served probe restores the primary in the same launch", async () => {
    const t = await recoveryRuntime();
    try {
      t.a.scriptResult(infraFailure("network"));
      t.b.script(succeeds("delivered on fallback"));
      const first = await runAgentTurn(t.runtime, specFor(t, 1));
      expect(first.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(1);
      expect(t.runtime.failedTiers?.size).toBe(1);

      // Cooling: the next turn starts on the fallback without touching a.
      t.b.script(succeeds("still on fallback"));
      const cooled = await runAgentTurn(t.runtime, specFor(t, 2));
      expect(cooled.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(1);

      makeDue(t.runtime);
      t.a.script(succeeds("recovered on primary"));
      const probed = await runAgentTurn(t.runtime, specFor(t, 3));
      expect(probed.record.model?.id).toBe("ma");
      expect(t.a.calls).toHaveLength(2);
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
      expect(
        resolveTurn(t.runtime, "implementer-b", "implementer-b").harness.id,
      ).toBe("a");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("cools again when the probe fails, and the following turn stays on the fallback", async () => {
    const t = await recoveryRuntime();
    try {
      t.a.scriptResult(infraFailure("network"));
      t.b.script(succeeds("fallback one"), { fallback: true });
      await runAgentTurn(t.runtime, specFor(t, 1));
      makeDue(t.runtime);

      t.a.scriptResult(infraFailure("rate"));
      const probed = await runAgentTurn(t.runtime, specFor(t, 2));
      expect(probed.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(2);
      const primary = resolveTurn(t.runtime, "implementer", "implementer")
        .tiers[0]!;
      expect(t.runtime.failedTiers?.size).toBe(1);
      expect(primary.harness.id).toBe("b");

      const next = await runAgentTurn(t.runtime, specFor(t, 3));
      expect(next.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(2);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("lets concurrent turns claim only one probe; the other serves on the fallback", async () => {
    const t = await recoveryRuntime();
    try {
      t.a.scriptResult(infraFailure("network"));
      t.b.script(succeeds("fallback"), { fallback: true });
      await runAgentTurn(t.runtime, specFor(t, 1));
      makeDue(t.runtime);

      let releaseProbe!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      t.a.script(async (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "probe recovered",
            changeSummary: "probe",
          }),
        );
        await gate;
        return fakeTurnResult(req);
      });
      const probeSpec = specFor(t, 2);
      const concurrentSpec = specFor(t, 3);
      const probing = runAgentTurn(t.runtime, probeSpec);
      for (let i = 0; i < 1_000 && t.a.calls.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 1));
      expect(t.a.calls).toHaveLength(2);

      const concurrent = await runAgentTurn(t.runtime, concurrentSpec);
      expect(concurrent.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(2);

      releaseProbe();
      const probed = await probing;
      expect(probed.record.model?.id).toBe("ma");
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("leaves a cancelled probe due and a thrown probe unstranded, so the next turn probes again", async () => {
    const t = await recoveryRuntime();
    try {
      t.a.scriptResult(infraFailure("network"));
      t.b.script(succeeds("fallback"), { fallback: true });
      await runAgentTurn(t.runtime, specFor(t, 1));
      const primary = primaryLeg(t);
      makeDue(t.runtime);

      t.a.scriptResult({ stop: { kind: "cancelled" } as const });
      const cancelled = await runAgentTurn(t.runtime, specFor(t, 2));
      expect(cancelled.record.stop?.kind).toBe("cancelled");
      expect(tierLatchState(t.runtime, primary)).toBe("due");

      t.a.script(() => {
        throw new Error("probe boom");
      });
      await expect(runAgentTurn(t.runtime, specFor(t, 3))).rejects.toThrow(
        "probe boom",
      );
      expect(tierLatchState(t.runtime, primary)).toBe("due");

      t.a.script(succeeds("recovered after abandonment"));
      const recovered = await runAgentTurn(t.runtime, specFor(t, 4));
      expect(recovered.record.model?.id).toBe("ma");
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("does not claim the tier probe while its quota pool is latched", async () => {
    const t = await recoveryRuntime();
    try {
      t.a.scriptResult(infraFailure("network"));
      t.b.script(succeeds("fallback"), { fallback: true });
      await runAgentTurn(t.runtime, specFor(t, 1));
      const primary = primaryLeg(t);
      makeDue(t.runtime);
      t.runtime.exhaustedPools.set("a+ma", {
        resetAt: Date.now() + 60_000,
      });

      const pooled = await runAgentTurn(t.runtime, specFor(t, 2));
      expect(pooled.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(1);
      // The pool skip took no tier claim: the leg is still merely due.
      expect(tierLatchState(t.runtime, primary)).toBe("due");

      t.runtime.exhaustedPools.delete("a+ma");
      t.a.script(succeeds("recovered once pool is free"));
      const recovered = await runAgentTurn(t.runtime, specFor(t, 3));
      expect(recovered.record.model?.id).toBe("ma");
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("grows a subscription quota deadline to the quota window, not the infra retry interval", async () => {
    const t = await recoveryRuntime();
    try {
      t.runtime.configs.run.quota = { resetMinutes: 360 };
      t.a.scriptResult({
        stop: { kind: "infra", cause: "quota", details: "quota down" },
      });
      t.b.script(succeeds("fallback after quota"));
      const before = Date.now();
      const first = await runAgentTurn(t.runtime, specFor(t, 1));
      expect(first.record.model).toEqual({ id: "mb" });
      expect(t.a.calls).toHaveLength(1);

      const pool = t.runtime.exhaustedPools.get("a+ma");
      expect(pool).toBeDefined();
      const resetAfterMs = pool!.resetAt - before;
      // The first wait is only minutes, not INFRA_RETRY_MS (1 h).
      expect(resetAfterMs).toBeGreaterThanOrEqual(60_000);
      expect(resetAfterMs).toBeLessThan(INFRA_RETRY_MS);

      // Inconclusive probes grow the deadline until it reaches the
      // quota window cap (360 minutes).
      let lastDelta = 0;
      for (let i = 0; i < 10; i++) {
        const current = t.runtime.exhaustedPools.get("a+ma")!;
        const at = current.resetAt;
        const probe = takePoolCall(t.runtime.exhaustedPools, "a+ma", at);
        if (probe.kind !== "probe") throw new Error("expected a probe");
        settlePoolProbe(
          t.runtime.exhaustedPools,
          "a+ma",
          probe.claim,
          false,
          t.runtime.configs.run,
          at,
        );
        const next = t.runtime.exhaustedPools.get("a+ma")!;
        lastDelta = next.resetAt - at;
      }
      expect(lastDelta).toBe(360 * 60_000);
      expect(t.runtime.failedTiers?.size ?? 0).toBe(0);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

describe("transient tier recovery", () => {
  registerLatchMechanics();
  registerTurnRecovery();
});
