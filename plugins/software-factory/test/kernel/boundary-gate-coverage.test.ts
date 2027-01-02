import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { boundaryGate } from "../../src/kernel/boundary-gate.js";
import { prepareBoundary } from "../../src/kernel/boundary-stage.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { CONCERN_ID, recordConcern } from "./concern-fixtures.js";
import { cause, deriveState, task } from "./helpers.js";
import {
  planCheckFollowUpAsked,
  promptWithFolder,
} from "./launch-folder-helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

const TWO_TASKS = [task("alpha"), task("beta", { deps: ["alpha"] })];

const EPIC_PLAN = `# Plan

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
`;

function scriptAmendFollowUpTechLead(harness: FakeHarness, slug: string): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "the brief is stale",
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [
              {
                kind: "amend",
                slug,
                reason: "the brief is stale",
              },
            ],
            concerns: [],
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: TECH_LEAD_STEP }) },
  );
}

function scriptLeaveRoutePm(harness: FakeHarness, slug: string): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: `left ${slug} for the architect`,
          planCheckRoutes: [
            {
              slug,
              action: "leave",
              reason: "the brief is stale",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: techLeadFollowUpPrompt },
  );
}

function techLeadFollowUpPrompt(
  req: Parameters<typeof fakeTurnResult>[0],
): boolean {
  return whenTurn({ step: "pm" })(req) && planCheckFollowUpAsked(req);
}

function registerSkipAndDispatchabilityTests(): void {
  it("skips when pending work resolves through a merged continuation and a resolved milestone", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha"),
        task("gamma"),
        task("delta", { base: "gamma" }),
        task("m1-one", { milestone: "m1" }),
        task("m1-two", { milestone: "m1" }),
        task("beta", { deps: ["alpha", "gamma", "m1"] }),
      ],
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          scriptMeta(1, "park", { slug: "gamma", round: 1 }),
          { ok: true, cause: cause("failed: gamma could not finish") },
        );
        for (const slug of ["delta", "m1-one", "m1-two"]) {
          await runtime.store.appendRecord(scriptMeta(1, "merge", { slug }), {
            ok: true,
            commit: `commit-${slug}`,
          });
        }
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      const state = await deriveState(fx.runtime);
      expect(state.tasks.alpha?.status).toBe("ready");
      expect(state.tasks.beta?.status).toBe("pending");
      expect(state.tasks.gamma?.status).toBe("parked");
      expect(state.tasks.delta?.status).toBe("merged");
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("skips at the gate when pending work depends on a milestone with a cancelled member and a ready member", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("m1-one", { milestone: "m1" }),
        task("m1-two", { milestone: "m1" }),
        task("beta", { deps: ["m1"] }),
      ],
    });
    try {
      const context = await prepareBoundary(fx.runtime, { relaunch: false });
      const cancelledMember = context.state.tasks["m1-one"];
      if (cancelledMember === undefined)
        throw new Error("m1-one state missing");
      cancelledMember.status = "cancelled";
      expect(context.state.tasks["m1-two"]?.status).toBe("ready");
      expect(context.state.tasks.beta?.status).toBe("pending");
      const gate = await boundaryGate(context, { techLeadRouted: false });
      expect(gate.consult).toBe(false);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults at the gate when an open concern holds the only ready task with productive pending work", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["gamma"] }), task("gamma")],
      prepare: async (runtime) => {
        await recordConcern(runtime, "reporter");
        writeHold(runtime, CONCERN_ID, ["alpha"]);
      },
    });
    try {
      const context = await prepareBoundary(fx.runtime, { relaunch: false });
      const running = context.state.tasks.gamma;
      if (running === undefined) throw new Error("gamma state missing");
      running.status = "running";
      await expect(
        boundaryGate(context, { techLeadRouted: false }),
      ).resolves.toEqual({
        consult: true,
        cause: "no dispatchable ready plan work remains",
      });
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults at the gate when the only ready task is type-blocked with productive pending work", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha", { type: "blocked-type" }),
        task("beta", { deps: ["gamma"] }),
        task("gamma"),
      ],
      prepare: async (runtime) => {
        runtime.infraHandling = {
          incidents: [],
          advisoryGates: new Set(),
          blockedTaskTypes: new Set(["blocked-type"]),
        };
      },
    });
    try {
      const context = await prepareBoundary(fx.runtime, { relaunch: false });
      const running = context.state.tasks.gamma;
      if (running === undefined) throw new Error("gamma state missing");
      running.status = "running";
      await expect(
        boundaryGate(context, { techLeadRouted: false }),
      ).resolves.toEqual({
        consult: true,
        cause: "no dispatchable ready plan work remains",
      });
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when a pending steer names an epic architect", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      plan: EPIC_PLAN,
      prepare: async (runtime) => {
        await postSteer(
          runtime.store,
          "s1",
          "---\nepic: alpha\nat: boundary\n---\nHold this epic for its architect.\n",
        );
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when the holds read fails", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      prepare: async (runtime) => {
        const holds = runtime.store.mailbox.holds;
        removeTreeSync(holds);
        fs.mkdirSync(path.dirname(holds), { recursive: true });
        fs.writeFileSync(holds, "not a directory\n", "utf8");
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
}

function registerTechLeadRoutingTests(): void {
  it("does not take a PM turn with no plan checks for the tech lead follow-up", async () => {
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
      expect(pmTurns.map(techLeadFollowUpPrompt)).toEqual([false]);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when the tech lead's PM exhausts on productive ready and pending work", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      planCheckRounds: 1,
      check: (harness) => {
        scriptAmendFollowUpTechLead(harness, "alpha");
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(outcome({ summary: "no routes to offer" }));
            return fakeTurnResult(req);
          },
          { when: techLeadFollowUpPrompt, fallback: true },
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
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === TECH_LEAD_STEP,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults on the next boundary when a boundary check's PM left a follow-up", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha"),
        task("beta", { deps: ["alpha"] }),
        task("historical", { deps: ["missing"] }),
      ],
      planCheckRounds: 1,
      check: (harness) => {
        scriptAmendFollowUpTechLead(harness, "alpha");
        scriptLeaveRoutePm(harness, "alpha");
      },
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          scriptMeta(1, "merge", { slug: "historical" }),
          { ok: true, commit: "historical-commit" },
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
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
      );

      const second = await runBoundary(fx.runtime, { relaunch: false });
      expect(second.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === TECH_LEAD_STEP,
        ),
      ).toHaveLength(2);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when the last completed check returned an architect verdict", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          { iteration: 1, step: TECH_LEAD_STEP, round: 1, actor: "agent" },
          {
            ok: true,
            outcome: outcome({
              summary: "direction problem",
              planCheck: {
                verdict: "architect",
                evidence: [],
                followUps: [],
                concerns: [],
              },
            }),
          },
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
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === TECH_LEAD_STEP,
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults when a completed check left uncommitted follow-ups", async () => {
    const fx = await boundaryFixture({
      tasks: TWO_TASKS,
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          { iteration: 1, step: TECH_LEAD_STEP, round: 1, actor: "agent" },
          {
            ok: true,
            outcome: outcome({
              summary: "unrouted follow-ups",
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
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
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
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
      );

      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === TECH_LEAD_STEP,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
}

describe("boundary consult gate branch coverage", () => {
  registerSkipAndDispatchabilityTests();
  registerTechLeadRoutingTests();
});
