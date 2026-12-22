import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import type { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  expectLaunch,
  makeGoal,
  stateOf,
  storeOf,
} from "./e2e-helpers.js";
import { causeText } from "./helpers.js";
import {
  ALPHA_BRIEF,
  ALPHA_RISK,
  BETA_RISK,
  epicTask,
  expectBoundarySummaries,
  expectChainPacks,
  expectChainState,
  forwardHolds,
  reviewedPlan,
  scriptConcernTasks,
} from "./saga-helpers.js";
import {
  epicOf,
  iterationOf,
  passOf,
  pmScope,
  readPack,
  readPackData,
} from "./saga-turns.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const PROCESS = "hierarchy:\n  depth: 2\n";

const GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
- epic \`beta\` | architect \`subarchitect\` | plan \`epics/beta.md\` | scope \`beta.txt\` | opened i1 | active
`;

const ALPHA_PLAN = `# Epic alpha

## Milestone 1

- \`alpha.build\` — create alpha.txt.
  - done: alpha.txt exists.
`;

const BETA_PLAN = `# Epic beta

## Milestone 1

- \`beta.build\` — create beta.txt.
  - done: beta.txt exists.
`;

describe("saga boundary at depth 2", () => {
  registerSagaBoundaryAtDepth2Part1();
});

/** The shared state of the saga-boundary test. */
interface SagaBoundaryCtx {
  goal: ReturnType<typeof makeGoal>;
  planPath: string;
  alphaPlan: string;
  betaPlan: string;
  harness: FakeHarness;
  alphaSecondSession: string | undefined;
  topDonePack: string;
}

/** Iteration 1: the main architect registers two epics. */
function scriptBoundaryArchitectI1(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(promptWithFolder(req)).toContain("## Architect register");
      fs.writeFileSync(ctx.planPath, GOAL_PLAN, "utf8");
      turnedCtx.writeOutcome(
        outcome({
          summary: "split into alpha and beta",
          decision: "continue",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i1-architect-") },
  );
}

/** Alpha plans and keeps its epic open, then edits the main plan it does not own. */
function scriptBoundaryAlphaPlan(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.session).toBeUndefined();
      expect(epicOf(req)).toBe("alpha");
      expect(fs.existsSync(ctx.alphaPlan)).toBe(false);
      fs.mkdirSync(path.dirname(ctx.alphaPlan), { recursive: true });
      fs.writeFileSync(ctx.alphaPlan, ALPHA_PLAN, "utf8");
      fs.appendFileSync(ctx.planPath, "\nforeign alpha write\n", "utf8");
      turnedCtx.writeOutcome(
        outcome({ summary: "epic alpha planned", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicOf(req) === "alpha" },
  );
}

/** Beta plans its epic and closes it: the middle iteration leaves beta out. */
function scriptBoundaryBetaPlan(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.session).toBeUndefined();
      expect(epicOf(req)).toBe("beta");
      fs.mkdirSync(path.dirname(ctx.betaPlan), { recursive: true });
      fs.writeFileSync(ctx.betaPlan, BETA_PLAN, "utf8");
      turnedCtx.writeOutcome(
        outcome({ summary: "epic beta planned", decision: "done" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => epicOf(req) === "beta" },
  );
}

/** Each PM derives only its own scope; the top files no goal task. */
function scriptBoundaryPmI1(ctx: SagaBoundaryCtx): void {
  for (const [epic, slug, file] of [
    ["alpha", "alpha.build", "alpha.txt"],
    ["beta", "beta.build", "beta.txt"],
    [undefined, undefined, undefined],
  ] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(pmScope(req)).toBe(epic ?? "goal");
        if (epic === undefined) {
          turnedCtx.writeOutcome(outcome({ summary: "no goal-level tasks" }));
          return fakeTurnResult(req);
        }
        const effective = promptWithFolder(req).replaceAll("\\", "/");
        const sibling = epic === "alpha" ? "beta" : "alpha";
        expect(effective).toContain(`epics/${epic}.md`);
        expect(effective).not.toContain(`epics/${sibling}.md`);
        expect(effective).not.toContain("- goal:");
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
        when: (req) =>
          pmScope(req) === (epic ?? "goal") &&
          iterationOf(req).includes("-i1-"),
      },
    );
  }
}

/** Iteration 2's bottom-up report: alpha reports its own concern upward. */
function scriptBoundaryI2Report(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      // The report changes no plan and the top turn has not run yet.
      const pack = readPack(req);
      expect(pack).toContain(
        "# Context pack — goal demo, epic `alpha`, iteration 2",
      );
      expect(pack).toContain("; 1 epic (0 done)");
      expect(pack).toContain("(#forwarded)");
      expect(readPackData(req)).toContain(ALPHA_RISK);
      expect(readPackData(req)).not.toContain(BETA_RISK);
      turnedCtx.writeOutcome(
        outcome({
          summary: "alpha reports its brief",
          decision: "continue",
          concerns: [
            {
              kind: "risk",
              calibration: "architect",
              text: ALPHA_BRIEF,
              evidence: "alpha.txt:1",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i2-subarchitect-") },
  );
}

/** Iteration 2's top turn chooses alpha; the report brief already reached its pack. */
function scriptBoundaryI2Architect(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(promptWithFolder(req)).toContain("## Architect register");
      const pack = readPack(req);
      expect(pack).not.toContain(ALPHA_RISK);
      expect(pack).not.toContain(BETA_RISK);
      expect(pack).toContain(ALPHA_BRIEF);
      expect(pack).toContain("- `alpha`: open");
      expect(pack).toContain("- `beta`: done");
      fs.appendFileSync(
        ctx.planPath,
        "\n## Milestone 2\n- keep the cross-epic interface stable.\n",
        "utf8",
      );
      fs.appendFileSync(ctx.alphaPlan, "\nforeign main write\n", "utf8");
      turnedCtx.writeOutcome(
        outcome({
          summary: "direction holds",
          decision: "continue",
          epicConsults: ["alpha"],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i2-architect-") },
  );
}

/** Iteration 2's top-down direction: only alpha runs, in its own session. */
function scriptBoundaryI2Direction(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      // The main architect's foreign write was rolled back before this turn.
      expect(fs.existsSync(ctx.alphaPlan)).toBe(true);
      expect(fs.readFileSync(ctx.alphaPlan, "utf8")).not.toContain(
        "foreign main write",
      );
      expect(req.session?.compacted).toBe(true);
      ctx.alphaSecondSession = req.session?.id;
      fs.writeFileSync(
        ctx.alphaPlan,
        `${ALPHA_PLAN.replace(
          "- `alpha.build` — create alpha.txt.\n  - done: alpha.txt exists.\n",
          "- `alpha.build` — merged.\n",
        )}\n## Milestone 2\n- hold.\n`,
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({ summary: "epic alpha reviewed", decision: "done" }),
      );
      return fakeTurnResult(req);
    },
    {
      when: (req) => epicOf(req) === "alpha" && passOf(req) === "direction",
    },
  );
}

/** Iteration 2: alpha reports upward, the architect chooses, alpha takes direction. */
function scriptBoundaryIteration2(ctx: SagaBoundaryCtx): void {
  scriptBoundaryI2Report(ctx);
  scriptBoundaryI2Architect(ctx);
  scriptBoundaryI2Direction(ctx);
  ctx.harness.script(
    (req, turnedCtx) => {
      turnedCtx.writeOutcome(outcome({ summary: "no new tasks" }));
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) =>
        pmScope(req) !== undefined && iterationOf(req).includes("-i2-"),
    },
  );
}

/** Iteration 3 is the goal's last: both epics report upward and take no direction. */
function scriptBoundaryReportsI3(ctx: SagaBoundaryCtx): void {
  for (const epic of ["alpha", "beta"] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        const pack = readPack(req);
        expect(pack).toContain("; 1 epic (1 done)");
        // Beta sat the middle iteration out, so its pack still carries the
        // task concern the middle iteration never showed it.
        if (epic === "beta") {
          expect(readPackData(req)).toContain(BETA_RISK);
          expect(readPackData(req)).not.toContain(ALPHA_RISK);
        }
        turnedCtx.writeOutcome(
          outcome({ summary: `${epic} final report`, decision: "done" }),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          iterationOf(req).includes("-i3-subarchitect-") &&
          epicOf(req) === epic,
      },
    );
  }
}

/** Iteration 3: the brief was settled at the iteration-2 turn; both epics are done. */
function scriptBoundaryArchitectI3(ctx: SagaBoundaryCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      ctx.topDonePack = readPack(req);
      // The iteration-2 architect's pack showed the brief; that turn settled it.
      expect(ctx.topDonePack).not.toContain(ALPHA_BRIEF);
      expect(ctx.topDonePack).not.toContain(BETA_RISK);
      expect(ctx.topDonePack).not.toContain(ALPHA_RISK);
      expect(ctx.topDonePack).toContain("- `alpha`: done");
      expect(ctx.topDonePack).toContain("- `beta`: done");
      turnedCtx.writeOutcome(
        outcome({ summary: "goal complete", decision: "done" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => iterationOf(req).includes("-i3-architect-") },
  );
}

/** Iteration 1: both subarchitects planned, both tasks merged, sessions distinct. */
function expectBoundaryFirstIteration(
  ctx: SagaBoundaryCtx,
  records: Awaited<
    ReturnType<ReturnType<typeof createFolderStore>["listRecords"]>
  >,
  state: Awaited<ReturnType<typeof stateOf>>,
): void {
  const subarchitectRecords = records.filter(
    (record) => record.step === "subarchitect",
  );
  expect(
    subarchitectRecords
      .filter((record) => record.iteration === 1)
      .map((record) => record.architect)
      .sort(),
  ).toEqual(["alpha", "beta"]);
  expect(state.tasks["alpha.build"]?.status).toBe("merged");
  expect(state.tasks["beta.build"]?.status).toBe("merged");
  // Each has its own compacted session, distinct from the main architect's.
  const firstIteration = subarchitectRecords.filter(
    (record) => record.iteration === 1,
  );
  const alphaSession = firstIteration.find(
    (record) => record.architect === "alpha",
  )?.session;
  const betaSession = firstIteration.find(
    (record) => record.architect === "beta",
  )?.session;
  const mainSession = records.find((record) => record.step === "architect")
    ?.session?.id;
  expect(alphaSession?.id).toBeDefined();
  expect(betaSession?.id).toBeDefined();
  expect(new Set([alphaSession?.id, betaSession?.id, mainSession]).size).toBe(
    3,
  );
  for (const record of subarchitectRecords) {
    expect(record.session?.compacted).toBe(true);
  }
  // The subarchitect's main-plan write was rolled back and recorded.
  expect(fs.readFileSync(ctx.planPath, "utf8")).not.toContain(
    "foreign alpha write",
  );
  const alphaReconcile = records.find(
    (record) =>
      record.step === "subarchitect-reconcile" && record.architect === "alpha",
  );
  expect(causeText(alphaReconcile?.cause)).toContain("plan.md");
  // The main architect's epic-plan write was rolled back and recorded.
  expect(fs.readFileSync(ctx.alphaPlan, "utf8")).not.toContain(
    "foreign main write",
  );
  const mainReconcile = records.find(
    (record) => record.step === "architect-reconcile",
  );
  expect(causeText(mainReconcile?.cause)).toContain("epics/alpha.md");
}

/** Iteration 2: only alpha's subarchitect runs, reusing its session. */
function expectBoundarySecondIteration(
  ctx: SagaBoundaryCtx,
  records: Awaited<
    ReturnType<ReturnType<typeof createFolderStore>["listRecords"]>
  >,
  harness: FakeHarness,
): void {
  const subarchitectRecords = records.filter(
    (record) => record.step === "subarchitect",
  );
  const second = subarchitectRecords.filter((record) => record.iteration === 2);
  // The middle iteration reports alpha upward before the top turn and takes
  // its direction after; beta is job-done, so neither pass consults it.
  expect(second.map((record) => record.architect)).toEqual(["alpha", "alpha"]);
  const architectRecord = records.find(
    (record) => record.step === "architect" && record.iteration === 2,
  );
  expect(second[0]?.seq).toBeLessThan(architectRecord?.seq ?? 0);
  expect(second[1]?.seq).toBeGreaterThan(architectRecord?.seq ?? 0);
  const alphaSession = subarchitectRecords.find(
    (record) => record.architect === "alpha" && record.iteration === 1,
  )?.session;
  expect(ctx.alphaSecondSession).toBe(alphaSession?.id);
  // Plan review ran once per changed plan: both in i1, the goal and alpha
  // plans (not beta's unchanged one) in i2.
  const reviews = harness.calls
    .filter((call) => fakeTurnIdentity(call).step === PLAN_REVIEW_STEP)
    .map((call) => ({
      iteration: fakeTurnIdentity(call).record.includes("-i1-") ? 1 : 2,
      plan: reviewedPlan(call, ctx.goal.goalDir),
    }));
  expect(
    reviews
      .filter((review) => review.iteration === 1)
      .map((review) =>
        path.relative(ctx.goal.goalDir, review.plan).replaceAll("\\", "/"),
      )
      .sort(),
  ).toEqual(["epics/alpha.md", "epics/beta.md", "plan.md"]);
  expect(
    reviews
      .filter((review) => review.iteration === 2)
      .map((review) =>
        path.relative(ctx.goal.goalDir, review.plan).replaceAll("\\", "/"),
      )
      .sort(),
  ).toEqual(["epics/alpha.md", "plan.md"]);
}

function registerSagaBoundaryAtDepth2Part1(): void {
  it(
    "runs one subarchitect per epic, chains concerns upward, and leaves a done epic out of the middle iteration",
    async () => {
      const goal = makeGoal({ processYaml: PROCESS });
      try {
        const ctx: SagaBoundaryCtx = {
          goal,
          planPath: goal.planPath,
          alphaPlan: path.join(goal.goalDir, "epics/alpha.md"),
          betaPlan: path.join(goal.goalDir, "epics/beta.md"),
          harness: new FakeHarness({ id: "fake" }),
          alphaSecondSession: undefined,
          topDonePack: "",
        };
        scriptBoundaryArchitectI1(ctx);
        scriptBoundaryAlphaPlan(ctx);
        scriptBoundaryBetaPlan(ctx);
        scriptBoundaryPmI1(ctx);
        ctx.harness.script(
          (req, turnedCtx) => {
            turnedCtx.writeOutcome(outcome({ summary: "concerns passed on" }));
            return fakeTurnResult(req);
          },
          {
            when: (req) => fakeTurnIdentity(req).step === "pm",
            fallback: true,
          },
        );
        scriptConcernTasks(ctx.harness);
        scriptBoundaryIteration2(ctx);
        scriptBoundaryReportsI3(ctx);
        scriptBoundaryArchitectI3(ctx);

        // The PM forwarded both task risks upward before the boundary packs.
        forwardHolds(goal, [
          recordedConcernId({ kind: "risk", text: ALPHA_RISK }),
          recordedConcernId({ kind: "risk", text: BETA_RISK }),
        ]);
        await expectLaunch(0, goal.repo, ctx.harness, 3);

        const store = storeOf(goal);
        const records = await store.listRecords();
        const state = await stateOf(goal.goalDir);
        expectBoundaryFirstIteration(ctx, records, state);
        expectBoundarySecondIteration(ctx, records, ctx.harness);
        expectBoundarySummaries(goal);
        expectChainPacks(goal, ctx.topDonePack);
        await expectChainState(goal);
      } finally {
        cleanup(goal);
      }
    },
    process.platform === "win32" ? 300_000 : 300_000,
  );
}
