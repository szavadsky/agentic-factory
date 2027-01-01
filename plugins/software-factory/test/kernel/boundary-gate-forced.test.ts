import { describe, expect, it } from "bun:test";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  type BoundaryOptions,
  runBoundary,
} from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import {
  PLAN_CHECK_STEP,
  planChecksSinceConsult,
} from "../../src/kernel/plan-check.js";
import { planCheckNotRunReason } from "../../src/kernel/plan-check-outcome.js";
import type { TaskFile } from "../../src/kernel/types.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  type Fixture,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import {
  planCheckFollowUpAsked,
  promptWithFolder,
} from "./launch-folder-helpers.js";

const TWO_TASKS: TaskFile[] = [
  task("alpha"),
  task("beta", { deps: ["alpha"] }),
];

function registerForcedTests(): void {
  const forced: {
    name: string;
    opts: (fx: Fixture) => Promise<Partial<BoundaryOptions>>;
    answerSteer?: string;
  }[] = [
    {
      name: "relaunch",
      opts: async () => ({ relaunch: true, digest: false }),
    },
    {
      name: "drained epic escalation",
      opts: async () => ({
        drainedEpics: [
          { epic: "alpha", cause: makeCause("blocked", "alpha drained") },
        ],
      }),
    },
    {
      name: "urgent steer",
      opts: async (fx) => {
        await postSteer(
          fx.runtime.store,
          "s1",
          "---\nurgent: true\n---\nNow.\n",
        );
        return {};
      },
      answerSteer: "s1",
    },
  ];

  for (const entry of forced) {
    it(`consults when a forced reason applies: ${entry.name}`, async () => {
      const fx = await boundaryFixture({ tasks: TWO_TASKS });
      try {
        const opts = await entry.opts(fx);
        let consulted = false;
        scriptConsult(fx.harness, fx.runtime.store.goalDir, {
          onConsult: () => {
            consulted = true;
          },
          ...(entry.answerSteer ? { answerSteer: entry.answerSteer } : {}),
        });
        const boundary = await runBoundary(fx.runtime, {
          relaunch: false,
          ...opts,
        });
        expect(boundary.stop).toBeUndefined();
        expect(consulted).toBe(true);
      } finally {
        cleanupFlowRepo(fx.repo);
      }
    });
  }

  it("does not consult for an open CI/CD concern; the plan checker still runs", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      prepare: async (runtime) => {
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
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, {
        relaunch: false,
      });
      expect(consulted).toBe(false);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(0);
      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ).length,
      ).toBeGreaterThan(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
}

function registerCheckerTests(): void {
  it("does not take a PM turn with no plan checks for the plan-check PM", async () => {
    const fx = await boundaryFixture({ tasks: TWO_TASKS });
    try {
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        decision: "continue",
      });
      await runBoundary(fx.runtime, { relaunch: true, digest: false });
      const pmTurns = fx.harness.calls.filter(whenTurn({ step: "pm" }));
      expect(pmTurns.map(promptWithFolder)).toEqual([
        expect.stringMatching(/^- `PC` = none$/m),
      ]);
      expect(pmTurns.map(planCheckPm)).toEqual([false]);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when the plan checker routes to the architect even with ready and pending work", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      check: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "direction problem",
                planCheck: {
                  verdict: "architect",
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
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when the checker's PM leaves a follow-up for the architect", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      check: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "alpha's brief is stale",
                planCheck: {
                  verdict: "progress",
                  evidence: [],
                  followUps: [
                    {
                      kind: "amend",
                      slug: "alpha",
                      reason: "the brief needs the architect",
                    },
                  ],
                  concerns: [],
                },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: PLAN_CHECK_STEP }) },
        );
      },
    });
    try {
      fx.harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "left alpha for the architect",
              planCheckRoutes: [
                {
                  slug: "alpha",
                  action: "leave",
                  reason: "the brief needs the architect",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => planCheckPm(req) },
      );
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("keeps the base PM-ladder architect result before the gate", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["ghost"] })],
      check: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "beta depends on a missing task",
                planCheck: {
                  verdict: "progress",
                  evidence: [
                    {
                      item: "beta",
                      status: "missing",
                      evidence: "beta depends on ghost, which no task declares",
                    },
                  ],
                  followUps: [
                    {
                      kind: "cancel",
                      slug: "beta",
                      reason: "the dead dep is not derivable",
                    },
                  ],
                  concerns: [],
                },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: PLAN_CHECK_STEP }) },
        );
      },
    });
    try {
      fx.harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "left beta for the architect",
              planCheckRoutes: [
                {
                  slug: "beta",
                  action: "leave",
                  reason: "the dead dep is not the plan's to derive",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => planCheckPm(req) },
      );
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("PM ladder routed to the architect");
      expect(architectCalled(fx.harness)).toBe(false);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("records a checker outage as not run without stopping before the gate", async () => {
    const fx = await boundaryFixture({ tasks: TWO_TASKS });
    try {
      fx.runtime.configs.run.onInfra = "stop";
      fx.runtime.exhaustedPools.set(
        `fake+${fx.runtime.configs.run.aliases["plan-checker"]!.model}`,
        {
          resetAt: Date.now() + 60 * 60_000,
        },
      );
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      expect(architectCalled(fx.harness)).toBe(false);
      const checks = (await fx.runtime.store.listRecords()).filter(
        (record) => record.step === PLAN_CHECK_STEP,
      );
      expect(checks).toHaveLength(1);
      expect(checks[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "unavailable",
      });
      expect(checks[0]?.planCheckOrigin).toBe("boundary");
      expect(planCheckNotRunReason(checks[0]!)).toBeDefined();
      expect(planChecksSinceConsult(checks)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
}

function planCheckPm(req: Parameters<typeof fakeTurnResult>[0]): boolean {
  if (!whenTurn({ step: "pm" })(req)) return false;
  return planCheckFollowUpAsked(req);
}

describe("boundary consult gate forced and checker paths", () => {
  registerForcedTests();
  registerCheckerTests();
});
