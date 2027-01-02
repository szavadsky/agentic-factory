/**
 * Item 40 at the boundary: a spent plan-check budget alone forces no consult
 * and suppresses no referral; a forced consult gets status only; the last
 * eligible ready task still dispatches on boundary re-entry with a spent
 * budget, with or without an unavailable-pipeline advisory.
 */
import { describe, expect, it } from "bun:test";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  planCheckCalls,
  scriptConsult,
  seedWaveEndSpentRound,
} from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** One plan-check round already spent in iteration 1. */
async function seedSpentRound(
  runtime: KernelRuntime,
  verdict: "progress" | "architect" = "progress",
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, step: TECH_LEAD_STEP, round: 1, actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        summary: "checked",
        planCheck: {
          verdict,
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    },
  );
}

/** A failing raise whose pipeline timed out: an advisory (`blocking: false`). */
async function seedAdvisory(runtime: KernelRuntime): Promise<void> {
  const turn = await runtime.store.startRecord({
    iteration: 1,
    step: "implement",
    round: 1,
    actor: "agent",
    slug: "alpha",
  });
  await turn.finish({
    ok: true,
    outcome: {
      ending: { ending: "integrate" },
      summary: "alpha done",
      concerns: [],
      forward: [],
      cicdConcern: { kind: "failing", summary: "goal gates red" },
    },
  });
  await runtime.store.appendRecord(
    scriptMeta(1, DEV_PIPELINE_STEP, { slug: "alpha" }),
    {
      ok: true,
      cicdPipeline: {
        concernSeq: turn.meta.seq,
        kind: "failing",
        outcome: "cannot close",
        summary: "dev-pipeline could not run: timed out after 120s",
        worktree: runtime.store.goalDir,
        couldNotStart: true,
      },
    },
  );
}

describe("cicd boundary drain: spent plan-check budget at the boundary", () => {
  it("dispatches the last ready task on boundary re-entry with a spent budget, no consult", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedWaveEndSpentRound(runtime);
      },
    });
    try {
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("still dispatches the last ready task with a spent budget and a pipeline advisory", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedWaveEndSpentRound(runtime);
        await seedAdvisory(runtime);
      },
    });
    try {
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("a forced consult with a spent budget still gets status only, never a follow-up round", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedSpentRound(runtime);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: true });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      // Exactly one status-only tech lead turn ran; no follow-up PM routed.
      expect(planCheckCalls(fx)).toBe(1);
      const records = await fx.runtime.store.listRecords();
      expect(
        records.filter((record) => record.step === "plan-check-routes"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("a spent budget does not suppress a goal referral since the last consult", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedSpentRound(runtime, "architect");
      },
    });
    try {
      await expectConsult(fx);
      expect(planCheckCalls(fx)).toBe(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("boundary checks do not advance the plan-check round across iterations", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 2,
      // Two explicit scripts: the harness's own techlead fallback answers
      // `architect`, so a fallback here would never serve these rounds.
      check: (harness) => {
        const clean: FakeTurnHandler = (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "plan stands",
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [],
                concerns: [],
              },
            }),
          );
          return fakeTurnResult(req);
        };
        harness.script(clean, { when: whenTurn({ step: TECH_LEAD_STEP }) });
        harness.script(clean, { when: whenTurn({ step: TECH_LEAD_STEP }) });
      },
    });
    try {
      const first = await runBoundary(fx.runtime, { relaunch: false });
      const second = await runBoundary(fx.runtime, { relaunch: false });
      expect(first.decision).toBe("continue");
      expect(second.decision).toBe("continue");
      expect(architectCalled(fx.harness)).toBe(false);
      const rounds = (await fx.runtime.store.listRecords())
        .filter(
          (record) =>
            record.step === TECH_LEAD_STEP &&
            record.actor === "agent" &&
            record.architect === undefined,
        )
        .map((record) => record.round);
      expect(rounds).toEqual([1, 1]);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
});
