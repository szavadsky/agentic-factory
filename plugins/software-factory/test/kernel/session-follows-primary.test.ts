import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { latchFailedTier } from "../../src/kernel/flow-context-targets.js";
import { latchPool } from "../../src/kernel/quota-pools.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

function sessionOn(
  harness: string,
  model: string,
  cwd: string,
  compacted = false,
): SessionRef {
  return {
    harness,
    id: "s-1",
    cwd,
    model: { id: model },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted,
  };
}

const chain = {
  harness: "a",
  model: "ma",
  fallbacks: [{ harness: "a", model: "mb" }],
};

function registerTargetTests(): void {
  for (const compacted of [false, true]) {
    it(`returns a ${compacted ? "compacted " : ""}fallback-leg session to the live primary`, async () => {
      const t = await tierRuntime(chain);
      try {
        const target = resolveTurn(
          t.runtime,
          "implementer",
          "implementer",
          undefined,
          sessionOn("a", "mb", t.repo.dir, compacted),
        );
        expect(target.model.id).toBe("ma");
        expect(target.tierOffset).toBe(0);
        expect(target.tiers.map((tier) => tier.model.id)).toEqual(["ma", "mb"]);
      } finally {
        cleanupFlowRepo(t.repo);
      }
    });
  }

  it("stays on the fallback leg while the primary is latched", async () => {
    const t = await tierRuntime(chain);
    try {
      const primary = resolveTurn(t.runtime, "implementer", "implementer");
      latchFailedTier(t.runtime, primary.tiers[0]!);
      const target = resolveTurn(
        t.runtime,
        "implementer",
        "implementer",
        undefined,
        sessionOn("a", "mb", t.repo.dir),
      );
      expect(target.model.id).toBe("mb");
      expect(target.tierOffset).toBe(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("stays on the fallback leg while the primary's pool is exhausted", async () => {
    const t = await tierRuntime(chain);
    try {
      latchPool(t.runtime.exhaustedPools, "a+ma", Date.now() + 3_600_000);
      const target = resolveTurn(
        t.runtime,
        "implementer",
        "implementer",
        undefined,
        sessionOn("a", "mb", t.repo.dir),
      );
      expect(target.model.id).toBe("mb");
      expect(target.tierOffset).toBe(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("leaves a primary-leg session on the primary", async () => {
    const t = await tierRuntime(chain);
    try {
      const target = resolveTurn(
        t.runtime,
        "implementer",
        "implementer",
        undefined,
        sessionOn("a", "ma", t.repo.dir),
      );
      expect(target.model.id).toBe("ma");
      expect(target.tierOffset).toBe(0);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRunTests(): void {
  it("resumes the session with the primary model on a switch-capable harness", async () => {
    const t = await tierRuntime(chain);
    try {
      const session = sessionOn("a", "mb", t.repo.dir, true);
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on primary" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target: resolveTurn(
          t.runtime,
          "implementer",
          "implementer",
          undefined,
          session,
        ),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]?.model.id).toBe("ma");
      expect(t.a.calls[0]?.session?.id).toBe("s-1");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("starts a fresh primary session with the resume fragment when the harness cannot take the session", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      fs.writeFileSync(path.join(t.repo.dir, "edited.txt"), "work\n");
      execFileSync("git", ["add", "edited.txt"], { cwd: t.repo.dir });
      const session = sessionOn("b", "mb", t.repo.dir);
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on primary" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target: resolveTurn(
          t.runtime,
          "implementer",
          "implementer",
          undefined,
          session,
        ),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(t.b.calls).toHaveLength(0);
      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]?.session).toBeUndefined();
      expect(t.a.calls[0]?.prompt).toStartWith("- resume: assess status first");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

describe("session follows the live primary leg", () => {
  registerTargetTests();
  registerRunTests();
});
