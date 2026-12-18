/**
 * Item 40 at the boundary: a spent checker budget alone forces no consult
 * and suppresses no referral; a forced consult gets status only; the last
 * eligible ready task still dispatches on boundary re-entry with a spent
 * budget, with or without an unavailable-pipeline advisory.
 */
import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { CICD_ESCALATION_STEP } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { setEpicDrain } from "../../src/kernel/dispatch-state.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { DispatchResult } from "../../src/kernel/dispatch-types.js";
import { endWave, seedConcernRaise } from "./dev-cicd-dispatch-helpers.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { task, waveDispatchState as dispatchState } from "./helpers.js";
import {
  cleanupFlowRepo,
  DEFAULT_ALIASES,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

/** One checker round already spent in iteration 1. */
async function seedSpentRound(
  runtime: KernelRuntime,
  verdict: "progress" | "architect" = "progress",
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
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
      status: "done",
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

function planCheckCalls(
  fx: Awaited<ReturnType<typeof boundaryFixture>>,
): number {
  return fx.harness.calls.filter(
    (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
  ).length;
}

const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};

describe("cicd boundary drain: spent checker budget at the boundary", () => {
  it("dispatches the last ready task on boundary re-entry with a spent budget, no consult", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedSpentRound(runtime);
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
  }, 120_000);

  it("still dispatches the last ready task with a spent budget and a pipeline advisory", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedSpentRound(runtime);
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
  }, 120_000);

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
      // Exactly one status-only checker turn ran; no follow-up PM routed.
      expect(planCheckCalls(fx)).toBe(1);
      const records = await fx.runtime.store.listRecords();
      expect(
        records.filter((record) => record.step === "plan-check-routes"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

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
  }, 120_000);

  it("counts checker rounds per scope since the last consult across iterations", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 2,
      // Two explicit scripts: the harness's own plancheck fallback answers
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
        harness.script(clean, { when: whenTurn({ step: PLAN_CHECK_STEP }) });
        harness.script(clean, { when: whenTurn({ step: PLAN_CHECK_STEP }) });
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
            record.step === PLAN_CHECK_STEP &&
            record.actor === "agent" &&
            record.architect === undefined,
        )
        .map((record) => record.round);
      expect(rounds).toEqual([1, 2]);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});

describe("cicd advisory and blocking drains", () => {
  it("an advisory pipeline timeout does not drain, but a later blocking red still does", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: DEFAULT_ALIASES,
      process: FLAG_ON,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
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
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "failing",
        summary: "goal-branch CI workflow fails on tests gate",
      });
      const dev = task("dev-1");
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, dev);
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      const raiseSeq = (await runtime.store.listRecords()).find(
        (record) => record.step === "implement" && record.slug === "dev-1",
      )!.seq;
      // The pipeline could not run (timed out): an advisory, never a drain.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "dev-1",
          step: DEV_PIPELINE_STEP,
          round: 1,
          actor: "script",
        },
        {
          ok: true,
          cicdPipeline: {
            concernSeq: raiseSeq,
            kind: "failing",
            outcome: "cannot close",
            summary: "dev-pipeline could not run: timed out",
            worktree: runtime.store.goalDir,
            couldNotStart: true,
          },
        },
      );

      const state = dispatchState(runtime, [dev.slug]);
      const wave = await endWave(runtime, state);

      expect(state.drain).toBeUndefined();
      expect((wave as DispatchResult).reason).toBe("boundary");
      expect(
        harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "subarchitect",
        ),
      ).toBe(false);
      expect(
        harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toBe(false);

      // A later confirmed blocking red still drains to the boundary.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "dev-1",
          step: DEV_PIPELINE_STEP,
          round: 1,
          actor: "script",
        },
        {
          ok: true,
          cicdPipeline: {
            concernSeq: raiseSeq,
            kind: "failing",
            outcome: "ok",
            summary: "pipeline green",
            worktree: runtime.store.goalDir,
          },
        },
      );
      await seedConcernRaise(repo, runtime, "dev-2", {
        kind: "failing",
        summary: "later blocking red on the tests gate",
      });
      await writeTask(runtime, task("dev-2"));

      const later = dispatchState(runtime, ["dev-2"]);
      const laterWave = await endWave(runtime, later);

      expect((laterWave as DispatchResult).reason).toBe("drained");
      expect(later.drain?.detail).toContain(
        "later blocking red on the tests gate",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("a gating escalation without an open cicd concern drains instead of spawning the drained epic's consult", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: DEFAULT_ALIASES,
      process: FLAG_ON,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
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
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "failing",
        summary: "goal-branch CI workflow fails on tests gate",
      });
      const dev = task("dev-1");
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, dev);
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      const raiseSeq = (await runtime.store.listRecords()).find(
        (record) => record.step === "implement" && record.slug === "dev-1",
      )!.seq;
      // The pipeline could not run (timed out): advisory only, so no open
      // blocking cicdConcern can be what drains the wave below.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "dev-1",
          step: DEV_PIPELINE_STEP,
          round: 1,
          actor: "script",
        },
        {
          ok: true,
          cicdPipeline: {
            concernSeq: raiseSeq,
            kind: "failing",
            outcome: "cannot close",
            summary: "dev-pipeline could not run: timed out",
            worktree: runtime.store.goalDir,
            couldNotStart: true,
          },
        },
      );
      // The orphaned skip: the repair closed unmerged and the incident was
      // escalated into the funnel as a gating concern, still unresolved.
      const escalationText =
        "failing CI/CD concern still open after repair cicd-repair-1 closed parked: goal-branch CI workflow fails on tests gate";
      const escalationId = recordedConcernId({
        kind: "risk",
        text: escalationText,
      });
      await runtime.store.appendRecord(scriptMeta(1, CICD_ESCALATION_STEP), {
        ok: true,
        cicdEscalation: {
          concernSeq: raiseSeq,
          repairSlug: "cicd-repair-1",
          gating: true,
        },
        outcome: outcome({
          summary: "escalated to the concerns funnel",
          concerns: [
            {
              kind: "risk",
              calibration: "architect",
              text: escalationText,
              evidence: "raised by dev-1",
            },
          ],
        }),
      });
      // Already PM-judged as a development gate, so the stall stage does
      // not re-judge it at this wave end.
      writeHold(runtime, escalationId, [], true);

      const snapshot = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      expect(snapshot.cicdConcern).toBeUndefined();

      const state = dispatchState(runtime, [dev.slug]);
      state.holds = [{ steer: escalationId, slugs: [], goal: true }];
      setEpicDrain(state, "e1", makeCause("boundary", "e1 drained"));
      const wave = await endWave(runtime, state);

      expect((wave as DispatchResult).reason).toBe("drained");
      expect(state.drain?.detail).toContain(
        `gating CI/CD concern drains to the boundary: concern ${escalationId} gates development`,
      );
      expect(
        harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "subarchitect",
        ),
      ).toBe(false);
      expect(
        harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
