import { describe, expect, it } from "bun:test";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { PLAN_CHECK_ROUTES_STEP } from "../../src/kernel/pm/steps.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("boundary checker sticky routing", () => {
  it("consults on a clean fresh checker round after an earlier round routed a leave", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          { iteration: 1, step: "architect", round: 1, actor: "agent" },
          { ok: true, outcome: outcome({ summary: "consulted" }) },
        );
        await runtime.store.appendRecord(
          { iteration: 1, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
          {
            ok: true,
            outcome: outcome({
              summary: "the brief is stale",
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [
                  {
                    kind: "amend",
                    slug: "alpha",
                    reason: "the brief is stale",
                  },
                ],
                concerns: [],
              },
            }),
          },
        );
        await runtime.store.appendRecord(
          scriptMeta(1, PLAN_CHECK_ROUTES_STEP, { slug: "alpha" }),
          {
            ok: true,
            outcome: outcome({
              summary: "left alpha for the architect",
              planCheckRoutes: [
                {
                  slug: "alpha",
                  action: "leave",
                  reason: "the brief is stale",
                },
              ],
            }),
          },
        );
      },
    });
    try {
      await expectConsult(fx, { iteration: 2 });
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults after a PM ladder architect exit whose follow-ups all continued", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha"),
        task("beta", { deps: ["gone"] }),
        task("delta", { deps: ["alpha"] }),
      ],
      check: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "beta's dependency is gone",
                planCheck: {
                  verdict: "progress",
                  evidence: [],
                  followUps: [
                    {
                      kind: "cancel",
                      slug: "beta",
                      reason: "beta depends on missing work",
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
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "continued beta",
                planCheckRoutes: [
                  {
                    slug: "beta",
                    action: "continue",
                    reason: "beta needs its missing work settled",
                  },
                ],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }) },
        );
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const first = await runBoundary(fx.runtime, { relaunch: false });
      expect(first.decision).toBe("continue");
      expect(first.cause).toContain("PM ladder routed to the architect");
      expect(first.cause).toContain(
        'task "beta" depends on missing task or milestone "gone"',
      );
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);

      fx.harness.script(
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
      const second = await runBoundary(fx.runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(second.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ),
      ).toHaveLength(2);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});
