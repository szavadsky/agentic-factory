import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import {
  resolveTurn,
  stepTarget,
  trivialResumeSession,
} from "../../src/kernel/flow-context.js";
import { strandedFrontSession } from "../../src/kernel/front-type.js";
import { latchPool } from "../../src/kernel/quota-pools.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { latchFailedTier } from "../../src/kernel/tier-latch.js";
import { tryAcquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { task } from "./helpers.js";
import { failedOutcome, stepRec } from "./retry-alternate-fixtures.js";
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

const crossHarness = {
  harness: "a",
  model: "ma",
  fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
};

type Runtime = Awaited<ReturnType<typeof tierRuntime>>;

function target(t: Runtime, session?: SessionRef) {
  return resolveTurn(
    t.runtime,
    "implementer",
    "implementer",
    undefined,
    session,
  );
}

const models = (t: ReturnType<typeof target>) =>
  t.tiers.map((tier) => tier.model.id);

function registerTargetTests(): void {
  for (const compacted of [false, true]) {
    it(`starts on the leg holding a ${compacted ? "compacted " : ""}fallback session, then follows alias order`, async () => {
      const t = await tierRuntime({
        harness: "a",
        model: "ma",
        fallbacks: [
          { harness: "a", model: "mb" },
          { harness: "a", model: "mc" },
        ],
      });
      try {
        const resumed = target(t, sessionOn("a", "mb", t.repo.dir, compacted));
        expect(resumed.model.id).toBe("mb");
        expect(resumed.tierOffset).toBe(1);
        expect(models(resumed)).toEqual(["mb", "ma", "mc"]);
        // A first turn has no session: alias order.
        expect(models(target(t))).toEqual(["ma", "mb", "mc"]);
      } finally {
        cleanupFlowRepo(t.repo);
      }
    });
  }

  it("stays on the fallback leg while the primary is latched", async () => {
    const t = await tierRuntime(chain);
    try {
      latchFailedTier(t.runtime, target(t).tiers[0]!);
      const resumed = target(t, sessionOn("a", "mb", t.repo.dir));
      expect(models(resumed)).toEqual(["mb"]);
      expect(resumed.tierOffset).toBe(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("stays on the fallback leg while the primary's pool is exhausted", async () => {
    const t = await tierRuntime(chain);
    try {
      latchPool(t.runtime.exhaustedPools, "a+ma", Date.now() + 3_600_000);
      const resumed = target(t, sessionOn("a", "mb", t.repo.dir));
      expect(models(resumed)).toEqual(["mb"]);
      expect(resumed.tierOffset).toBe(1);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("leaves a failed session leg for a live leg that can carry the session", async () => {
    const t = await tierRuntime(chain);
    try {
      latchFailedTier(t.runtime, target(t).tiers[1]!);
      expect(models(target(t, sessionOn("a", "mb", t.repo.dir)))).toEqual([
        "ma",
      ]);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("moves an escalated step to its escalation alias", async () => {
    const t = await tierRuntime(chain, {
      reviewer: {
        harness: "a",
        model: "ma-rev",
        fallbacks: [{ harness: "b", model: "mb-rev" }],
      },
      stronger: {
        harness: "a",
        model: "ma-esc",
        fallbacks: [{ harness: "b", model: "mb-esc" }],
      },
    });
    try {
      const flows = t.runtime.configs.process.flows;
      const file = task("task");
      const state = derive([file], [], flows).tasks.task!;
      const records = [
        stepRec(1, {
          step: "review",
          alias: "reviewer",
          outcome: failedOutcome(),
          session: sessionOn("b", "mb-rev", t.repo.dir),
        }),
      ];
      const next = () => stepTarget(t.runtime, file, state, "review", records);

      expect(next().model.id).toBe("mb-rev");

      flows[file.flow]!.steps.find((s) => s.id === "review")!.escalation = {
        afterLaunches: 1,
        alias: "stronger",
      };
      expect(next().alias).toBe("stronger");
      expect(models(next())).toEqual(["ma-esc", "mb-esc"]);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerAdmissionTests(): void {
  it("waits for a busy session leg instead of admitting another leg", async () => {
    const t = await tierRuntime(crossHarness);
    try {
      const resumed = target(t, sessionOn("b", "mb", t.repo.dir));
      const busy = semaphoresFor(t.runtime.configs).tryAcquire(["pool-b"]);
      expect(busy).toBeDefined();
      expect(tryAcquireAgentSlot(t.runtime, resumed, [])).toBeUndefined();

      busy!();
      const lease = tryAcquireAgentSlot(t.runtime, resumed, []);
      expect(lease?.target.model.id).toBe("mb");
      expect(lease && models(lease.target)).toEqual(["mb", "ma"]);
      lease?.release();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFrontTests(): void {
  it("resumes a front session held by a fallback harness", async () => {
    const t = await tierRuntime(chain, {
      front: {
        harness: "a",
        model: "ma",
        fallbacks: [{ harness: "b", model: "mb" }],
      },
    });
    try {
      const session = sessionOn("b", "mb", t.runtime.paths.goalCheckout);
      await t.runtime.store.appendRecord(
        {
          iteration: 1,
          step: "front",
          round: 1,
          actor: "agent",
          alias: "front",
          model: { id: "mb" },
        },
        { session },
      );
      const records = await t.runtime.store.listRecords();

      expect(
        await trivialResumeSession(t.runtime, task("tiny"), records, false),
      ).toEqual({ session, foreign: true });
      expect(await strandedFrontSession(t.runtime)).toEqual(session);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerRunTests(): void {
  it("resumes the session on the fallback leg that holds it", async () => {
    const t = await tierRuntime(chain);
    try {
      const session = sessionOn("a", "mb", t.repo.dir, true);
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on fallback" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target: target(t, session),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]?.model.id).toBe("mb");
      expect(t.a.calls[0]?.session?.id).toBe("s-1");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("returns to alias order when the session's leg fails", async () => {
    const t = await tierRuntime(crossHarness);
    try {
      fs.writeFileSync(path.join(t.repo.dir, "edited.txt"), "work\n");
      execFileSync("git", ["add", "edited.txt"], { cwd: t.repo.dir });
      const session = sessionOn("b", "mb", t.repo.dir);
      t.b.scriptResult({ stop: { kind: "infra", cause: "unavailable" } });
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on primary" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target: target(t, session),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(t.b.calls[0]?.session?.id).toBe("s-1");
      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]?.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("does not resume a session recorded in another worktree", async () => {
    const t = await tierRuntime(chain);
    try {
      const session = sessionOn(
        "a",
        "mb",
        path.join(t.repo.dir, "other-worktree"),
      );
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "done on fallback" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target: target(t, session),
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(t.a.calls).toHaveLength(1);
      expect(t.a.calls[0]?.model.id).toBe("mb");
      expect(t.a.calls[0]?.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

describe("a resumed turn follows the leg that holds its session", () => {
  registerTargetTests();
  registerAdmissionTests();
  registerFrontTests();
  registerRunTests();
});
