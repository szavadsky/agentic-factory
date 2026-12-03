import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  expectLaunch,
  makeGoal,
  outcome,
  pmScopeOf,
} from "./e2e-helpers.js";
import {
  ALPHA_PLAN,
  approver,
  BETA_PLAN,
  directionEpics,
  epicTask,
  expectPmScopes,
  expectScopedTasks,
  expectSteerIsolated,
  GOAL_PLAN,
  implementer,
  iterationOf,
  passOf,
  passTrace,
  readPack,
  reviewOrder,
  SAGA_PROCESS,
  type SagaPassCtx,
  STEER,
  STEER_TEXT,
  stepOf,
  writeEpicSteer,
} from "./saga-helpers.js";

/** A PM turn scoped to one epic, or the goal-level top PM when absent. */
function pmTurn(req: Parameters<FakeTurnHandler>[0], epic?: string): boolean {
  if (stepOf(req) !== "pm") return false;
  return epic
    ? req.prompt.includes(`- epic: \`${epic}\``)
    : !req.prompt.includes("- epic:");
}

function epicTurn(
  req: Parameters<FakeTurnHandler>[0],
  iteration: string,
  epic: string,
  pass: "report" | "direction",
): boolean {
  return (
    iterationOf(req).includes(iteration) &&
    req.prompt.includes(`- epic: \`${epic}\``) &&
    passOf(req) === pass
  );
}

/** Both epics' task implement/approve turns. */
function scriptSagaTasks(ctx: {
  goal: ReturnType<typeof makeGoal>;
  harness: FakeHarness;
}): void {
  ctx.harness.script(implementer("alpha.txt"), {
    when: (req) =>
      fakeTurnIdentity(req).slug === "alpha.build" &&
      fakeTurnIdentity(req).step === "implement",
  });
  ctx.harness.script(approver("alpha is correct"), {
    when: (req) =>
      fakeTurnIdentity(req).slug === "alpha.build" &&
      fakeTurnIdentity(req).step === "review",
  });
  ctx.harness.script(implementer("beta.txt"), {
    when: (req) =>
      fakeTurnIdentity(req).slug === "beta.build" &&
      fakeTurnIdentity(req).step === "implement",
  });
  ctx.harness.script(approver("beta is correct"), {
    when: (req) =>
      fakeTurnIdentity(req).slug === "beta.build" &&
      fakeTurnIdentity(req).step === "review",
  });
}

/** Iteration 1: the top registers both epics; the direction pass plans them. */
function scriptPassFirstIteration(ctx: SagaPassCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.prompt).toContain("## Architect register");
      fs.writeFileSync(ctx.planPath, GOAL_PLAN, "utf8");
      turnedCtx.writeOutcome(
        outcome({ summary: "split into alpha and beta", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i1-architect-") },
  );
  for (const [epic, plan, text] of [
    ["alpha", ctx.alphaPlan, ALPHA_PLAN],
    ["beta", ctx.betaPlan, BETA_PLAN],
  ] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(passOf(req)).toBe("direction");
        fs.mkdirSync(path.dirname(plan), { recursive: true });
        fs.writeFileSync(plan, text, "utf8");
        turnedCtx.writeOutcome(
          outcome({ summary: `epic ${epic} planned`, decision: "continue" }),
        );
        return fakeTurnResult(req);
      },
      { when: (req) => epicTurn(req, "-i1-", epic, "direction") },
    );
  }
  scriptPassDerivePms(ctx);
}

/** Iteration 1: each epic PM files its own task; the top files none. */
function scriptPassDerivePms(ctx: SagaPassCtx): void {
  for (const [epic, slug, file] of [
    ["alpha", "alpha.build", "alpha.txt"],
    ["beta", "beta.build", "beta.txt"],
  ] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(pmScopeOf(req)).toBe(epic);
        expect(req.prompt).toContain(`epics/${epic}.md`);
        expect(req.prompt).not.toContain("- goal:");
        expect(req.prompt).toContain(`- epic: \`${epic}\``);
        expect(req.prompt).not.toContain(STEER_TEXT);
        fs.mkdirSync(ctx.goal.tasksDir, { recursive: true });
        fs.writeFileSync(
          path.join(ctx.goal.tasksDir, `${slug}.md`),
          epicTask(slug, epic, file),
          "utf8",
        );
        turnedCtx.writeOutcome(outcome({ summary: `filed ${slug}` }));
        return fakeTurnResult(req);
      },
      {
        when: (req) => pmTurn(req, epic) && iterationOf(req).includes("-i1-"),
      },
    );
  }
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(pmScopeOf(req)).toBe("goal");
      expect(req.prompt).toContain("- goal:");
      expect(req.prompt).not.toContain("- epic `alpha`: ");
      expect(req.prompt).not.toContain("- epic `beta`: ");
      expect(req.prompt).not.toContain(STEER_TEXT);
      expect(req.prompt).toContain("alpha.build");
      expect(req.prompt).toContain("beta.build");
      // The steer drops after the top PM turn, so alpha's PM routes it next.
      writeEpicSteer(ctx.goal.goalDir, STEER, "alpha", STEER_TEXT);
      turnedCtx.writeOutcome(outcome({ summary: "no goal-level tasks" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) => pmTurn(req) && iterationOf(req).includes("-i1-"),
    },
  );
}

/**
 * The steer is alpha's: only alpha's PM routes it. Alpha's architect sees it in
 * its own pack, answers it, and the answer lands in the outbox.
 */
function scriptSteerPm(ctx: SagaPassCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.prompt).toContain(`- epic: \`alpha\``);
      expect(req.prompt).not.toContain("- goal:");
      expect(req.prompt).toContain(STEER_TEXT);
      turnedCtx.writeOutcome(
        outcome({
          summary: "alpha owns the steer",
          steerRoutes: [{ steer: STEER, route: "architect" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => pmTurn(req, "alpha") && req.prompt.includes(STEER_TEXT) },
  );
}

/** Iteration 2's bottom-up reports: alpha answers the steer, beta never sees it. */
function scriptPassI2Reports(ctx: SagaPassCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(passOf(req)).toBe("report");
      expect(readPack(req)).toContain("- `alpha`: open");
      expect(readPack(req)).toContain(STEER);
      turnedCtx.writeOutcome(
        outcome({
          summary: "alpha holds its interface",
          decision: "done",
          steerAnswers: [{ steer: STEER, answer: "alpha will hold" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicTurn(req, "-i2-", "alpha", "report") },
  );
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(passOf(req)).toBe("report");
      expect(readPack(req)).toContain("- `beta`: open");
      expect(readPack(req)).not.toContain(STEER);
      turnedCtx.writeOutcome(
        outcome({
          summary: "beta reports one gap",
          decision: "continue",
          concerns: [
            {
              kind: "risk",
              calibration: "architect",
              text: "beta needs a goal-level decision",
              evidence: "beta.txt:1",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicTurn(req, "-i2-", "beta", "report") },
  );
}

/** Iteration 2's top turn: beta's brief already reached it; it chooses beta. */
function scriptPassI2Architect(ctx: SagaPassCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(readPack(req)).toContain("beta needs a goal-level decision");
      expect(readPack(req)).not.toContain(STEER);
      fs.appendFileSync(
        ctx.planPath,
        "\n## Milestone 2\n- keep the cross-epic interface stable.\n",
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({
          summary: "beta takes the direction",
          decision: "continue",
          epicConsults: ["beta"],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i2-architect-") },
  );
}

/** Iteration 2's direction pass: only the chosen beta runs. */
function scriptPassI2Direction(ctx: SagaPassCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(passOf(req)).toBe("direction");
      fs.writeFileSync(
        ctx.betaPlan,
        `${BETA_PLAN.replace(
          "- `beta.build` — create beta.txt.\n  - done: beta.txt exists.\n",
          "- `beta.build` — merged.\n",
        )}\n## Milestone 2\n- hold.\n`,
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({ summary: "epic beta complete", decision: "done" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicTurn(req, "-i2-", "beta", "direction") },
  );
  // A direction turn for the unnamed epic is the regression the subset pins.
  // Run it like a healthy consult so the trace assertions name that fault.
  ctx.harness.script(
    (req, turnedCtx) => {
      fs.appendFileSync(ctx.alphaPlan, "\n## Milestone 2\n- hold.\n", "utf8");
      turnedCtx.writeOutcome(
        outcome({
          summary: "alpha took an unnamed direction",
          decision: "continue",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicTurn(req, "-i2-", "alpha", "direction") },
  );
}

/**
 * Iteration 2: both epics report upward, the top chooses beta, and only beta
 * takes the direction pass.
 */
function scriptPassMiddleIteration(ctx: SagaPassCtx): void {
  scriptPassI2Reports(ctx);
  scriptPassI2Architect(ctx);
  scriptPassI2Direction(ctx);
  for (const epic of ["alpha", "beta"] as const) {
    const summary = `${epic} has no new work`;
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(req.prompt).toContain(`- epic \`${epic}\`:`);
        expect(req.prompt).not.toContain("- goal:");
        expect(req.prompt).toContain(`- epic: \`${epic}\``);
        expect(req.prompt).not.toContain(STEER_TEXT);
        turnedCtx.writeOutcome(outcome({ summary }));
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          pmTurn(req, epic) &&
          iterationOf(req).includes("-i2-") &&
          !req.prompt.includes(STEER_TEXT),
      },
    );
  }
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.prompt).toContain("- goal:");
      expect(req.prompt).not.toContain("- epic `alpha`: ");
      expect(req.prompt).not.toContain("- epic `beta`: ");
      expect(req.prompt).not.toContain(STEER_TEXT);
      turnedCtx.writeOutcome(outcome({ summary: "no new tasks" }));
      return fakeTurnResult(req);
    },
    { when: (req) => pmTurn(req) && iterationOf(req).includes("-i2-") },
  );
}

/** The goal's last iteration reports both epics upward, then the top stops. */
function scriptPassDoneIteration(ctx: SagaPassCtx): void {
  for (const epic of ["alpha", "beta"] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(passOf(req)).toBe("report");
        expect(readPack(req)).toContain(`- \`${epic}\`: done`);
        turnedCtx.writeOutcome(
          outcome({ summary: `${epic} final report`, decision: "done" }),
        );
        return fakeTurnResult(req);
      },
      { when: (req) => epicTurn(req, "-i3-", epic, "report") },
    );
  }
  ctx.harness.script(
    (req, turnedCtx) => {
      turnedCtx.writeOutcome(
        outcome({ summary: "goal complete", decision: "done" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i3-architect-") },
  );
}

function registerSagaPassOrder(): void {
  it("records the saga passes in order across first, middle and done, consulting the chosen subset", async () => {
    const goal = makeGoal({ processYaml: SAGA_PROCESS });
    try {
      const ctx: SagaPassCtx = {
        goal,
        planPath: goal.planPath,
        alphaPlan: path.join(goal.goalDir, "epics/alpha.md"),
        betaPlan: path.join(goal.goalDir, "epics/beta.md"),
        harness: new FakeHarness({ id: "fake" }),
      };
      scriptPassFirstIteration(ctx);
      scriptSagaTasks(ctx);
      scriptSteerPm(ctx);
      scriptPassMiddleIteration(ctx);
      scriptPassDoneIteration(ctx);

      await expectLaunch(0, goal.repo, ctx.harness, 3);

      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      const records = await store.listRecords();
      // First: top-down only. Middle: checkers and reports bottom-to-top, the
      // top turn, then the top's chosen subset downward. Done: no direction.
      expect(passTrace(records, 1)).toEqual([
        "top",
        "subarchitect:alpha",
        "subarchitect:beta",
      ]);
      expect(passTrace(records, 2)).toEqual([
        "check:alpha",
        "check:beta",
        "check:goal",
        "subarchitect:alpha",
        "subarchitect:beta",
        "top",
        "subarchitect:beta",
      ]);
      expect(passTrace(records, 3)).toEqual([
        "check:alpha",
        "check:beta",
        "check:goal",
        "subarchitect:alpha",
        "subarchitect:beta",
        "top",
      ]);
      // Epic plans review before the goal plan, after the direction pass.
      expect(reviewOrder(ctx.harness, 2)).toEqual(["beta.md", "plan.md"]);
      // Only the named beta took the direction pass; alpha kept its plan.
      expect(directionEpics(ctx.harness, 2)).toEqual(["beta"]);
      // Each epic's own PM derived that epic's plan; the top filed none.
      expectScopedTasks(goal);
      await expectPmScopes(goal);
      // The epic steer stayed with alpha's PM and architect.
      expectSteerIsolated(ctx);
    } finally {
      cleanup(goal);
    }
  }, 120_000);
}

/** The repo's depth-1 opt-out: the register is never read, so no epic pass runs. */
function registerSagaDepthOneOptOut(): void {
  it("runs no epic pass when a repo override states depth 1", async () => {
    const goal = makeGoal({ processYaml: "hierarchy:\n  depth: 1\n" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, turnedCtx) => {
          expect(req.prompt).not.toContain("## Architect register");
          expect(req.prompt).not.toContain("- depth: `2`");
          // A depth-1 architect may still write a register; no pass reads it.
          fs.writeFileSync(goal.planPath, GOAL_PLAN, "utf8");
          turnedCtx.writeOutcome(
            outcome({ summary: "one architect", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      harness.script(
        (req, turnedCtx) => {
          expect(pmScopeOf(req)).toBe("goal");
          turnedCtx.writeOutcome(outcome({ summary: "no goal tasks" }));
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "pm" },
      );

      await expectLaunch(3, goal.repo, harness, 1);

      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "subarchitect",
        ),
      ).toEqual([]);
      expect(
        harness.calls.some((call) => fakeTurnIdentity(call).step === "pm"),
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  }, 120_000);
}

describe("saga passes at the default depth 2", () => {
  registerSagaPassOrder();
  registerSagaDepthOneOptOut();
});
