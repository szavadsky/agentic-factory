import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  recordEpicDrains,
  recordedEpicDrains,
} from "../../src/kernel/epic-drain-roster.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark } from "../../src/kernel/record.js";
import { cleanup, launch, makeGoal, writeTask } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, epicTask, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

const FLAG_ON = { hierarchy: { depth: 2, allowParallelArchitectFlows: true } };
const FLAG_ON_YAML =
  "hierarchy:\n  depth: 2\n  allowParallelArchitectFlows: true\n";

/** Fallback turns that carry a task through implement/review/plancheck. */
function scriptTaskTurns(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(req.cwd, `${fakeTurnIdentity(req).slug}.txt`),
        `implemented ${fakeTurnIdentity(req).slug}\n`,
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "progress",
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [],
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "pm has nothing to add" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  withKernelRoleFallbacks(harness);
}

/** Fallback boundary consults: architect and subarchitect both continue. */
function scriptBoundaryTurns(harness: FakeHarness, goalDir: string): void {
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(path.join(goalDir, "plan.md"), "\n## next\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "consulted", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({ summary: "epic consulted", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "subarchitect" }), fallback: true },
  );
}

describe("drained-epic roster carry composition", () => {
  it("carries drained epics through an ordinary work resume to the next boundary, exactly once across relaunch", async () => {
    const { repo, goal } = setupFlowRepo({ process: FLAG_ON, limits: {} });
    try {
      const seeder = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      fs.mkdirSync(path.join(seeder.store.goalDir, "epics"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(seeder.store.goalDir, "plan.md"),
        GOAL_PLAN,
        "utf8",
      );
      fs.writeFileSync(
        path.join(seeder.store.goalDir, "epics/alpha.md"),
        ALPHA_PLAN,
        "utf8",
      );
      fs.writeFileSync(
        path.join(seeder.store.goalDir, "epics/beta.md"),
        BETA_PLAN,
        "utf8",
      );
      writeTask(
        seeder.store.goalDir,
        epicTask("alpha.build", "alpha", "alpha.txt"),
      );
      writeTask(
        seeder.store.goalDir,
        epicTask("beta.build", "beta", "beta.txt"),
      );
      await appendPark(
        seeder.store,
        { iteration: 0, slug: "alpha.build", round: 1, revision: 0 },
        makeCause("failed", "parked for the test"),
      );
      const planned = await seeder.store.startRecord({
        iteration: 1,
        step: "architect",
        round: 1,
        actor: "agent",
      });
      await planned.finish({
        ok: true,
        outcome: {
          status: "done",
          summary: "planned",
          decision: "continue",
          concerns: [],
          forward: [],
        },
      });
      await recordEpicDrains(seeder.store, 1, [
        { epic: "alpha", cause: makeCause("steer", "alpha drained") },
      ]);
      // An open implement record makes the relaunch a work-phase resume.
      await seeder.store.startRecord({
        iteration: 1,
        step: "implement",
        round: 1,
        actor: "agent",
        slug: "beta.build",
      });

      const harness = new FakeHarness({ id: "fake" });
      await makeRuntime(repo, goal, { fake: harness });
      scriptBoundaryTurns(harness, seeder.store.goalDir);
      scriptTaskTurns(harness);
      await launch(repo, harness, 1);

      const recordsAfterResume = await seeder.store.listRecords();
      expect(
        recordedEpicDrains(recordsAfterResume, 1).map(({ epic }) => epic),
      ).toEqual(["alpha", "beta"]);

      const harness2 = new FakeHarness({ id: "fake" });
      scriptBoundaryTurns(harness2, seeder.store.goalDir);
      scriptTaskTurns(harness2);
      await launch(repo, harness2, 1);

      const pack = fs.readFileSync(
        path.join(seeder.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack.match(/- epic `alpha` drained:/g) ?? []).toHaveLength(1);
      expect(pack.match(/- epic `beta` drained:/g) ?? []).toHaveLength(1);

      const records = await seeder.store.listRecords();
      expect(
        records.filter(
          (record) => record.iteration === 2 && record.step === "architect",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("drained-epic roster escalated boundary", () => {
  it("an escalating front dispatch presents carried drains once and carries only fresh drains", async () => {
    const goal = makeGoal({
      processYaml: FLAG_ON_YAML,
      classYaml: "class: task\nslug: gamma.build\n",
    });
    try {
      writeTask(goal.goalDir, epicTask("gamma.build", "gamma", "gamma.txt"));

      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(goal.repo, "demo", { fake: harness });
      await recordEpicDrains(runtime.store, 0, [
        { epic: "alpha", cause: makeCause("steer", "alpha drained") },
      ]);

      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd, "gamma.build.txt"),
            "implemented gamma.build\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: {
                ending: "integrate",
                upscope: "gamma needs an architect",
              },
              summary: "gamma needs an architect",
              changeSummary: "add gamma.build.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            whenTurn({ step: "implement" })(req) &&
            fakeTurnIdentity(req).slug === "gamma.build",
        },
      );
      scriptBoundaryTurns(harness, goal.goalDir);
      scriptTaskTurns(harness);
      await launch(goal.repo, harness, 1);

      const pack1 = fs.readFileSync(
        path.join(goal.goalDir, contextPackRelPath(1)),
        "utf8",
      );
      expect(pack1.match(/drained epics: alpha/g) ?? []).toHaveLength(1);
      expect(pack1).toContain("## Escalated task (upscope)");

      const afterLaunch = await makeRuntime(goal.repo, "demo", {
        fake: new FakeHarness({ id: "fake" }),
      });
      const records = await afterLaunch.store.listRecords();
      const architect = records.find(
        (record) => record.iteration === 1 && record.step === "architect",
      );
      const gammaImplement = records.find(
        (record) =>
          record.iteration === 1 &&
          record.step === "implement" &&
          record.slug === "gamma.build",
      );
      expect(architect).toBeDefined();
      expect(gammaImplement).toBeDefined();
      expect(architect!.seq).toBeGreaterThan(gammaImplement!.seq);
      expect(recordedEpicDrains(records, 1).map(({ epic }) => epic)).toEqual(
        [],
      );

      const harness2 = new FakeHarness({ id: "fake" });
      scriptBoundaryTurns(harness2, goal.goalDir);
      scriptTaskTurns(harness2);
      await launch(goal.repo, harness2, 1);

      const pack2 = fs.readFileSync(
        path.join(goal.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack2).not.toContain("drained epics: alpha");
      expect(pack2).not.toContain("epic `alpha` drained:");
    } finally {
      cleanup(goal);
    }
  });
});
