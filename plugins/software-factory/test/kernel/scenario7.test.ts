import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { ARCHIVED_MARKER } from "../../src/kernel/context-archive.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  expectLaunch,
  implementerTurn,
  makeGoal,
  scriptDigest,
  simpleTask,
  stateOf,
  writePlan,
  writeTask,
} from "./e2e-helpers.js";
import { causeText } from "./helpers.js";
import {
  scriptConfirmStopping,
  scriptStallLeave,
  whenTurn,
} from "./s2-helpers.js";
import { scriptStallJudgedNothing } from "./stall-helpers.js";
import { outcome } from "./test-env.js";

const PLAN_1 = `# Milestone 1

## alpha
Create alpha.txt.
Done when: alpha.txt exists.

## p
Create p.txt; it will turn out to be blocked.
Done when: p.txt exists.

## beta
Depends on p landing first; create beta.txt.
Done when: beta.txt exists.

## gamma
Depends on p landing first; create gamma.txt.
Done when: gamma.txt exists.
`;

const PLAN_2 = `# Milestone 1

## alpha
Merged; keeps alpha.txt.

## beta
Create beta2.txt instead of the old beta direction.
Done when: beta2.txt exists.

## delta
Create delta.txt, independent of the parked work.
Done when: delta.txt exists.
`;

const ALPHA = simpleTask("alpha", "alpha.txt");
const P = simpleTask("p", "p.txt");
const BETA_1 = simpleTask("beta", "beta.txt", { deps: ["p"] });
const GAMMA = simpleTask("gamma", "gamma.txt", { deps: ["p"] });
const BETA_2 = simpleTask("beta", "beta2.txt", {
  title: "Create beta2",
  body: "The plan changed: beta2.txt replaces the old beta direction.",
});
const DELTA = simpleTask("delta", "delta.txt");

function scriptFirstIteration(harness: FakeHarness, goalDir: string): void {
  harness.script((req, ctx) => {
    writePlan(goalDir, PLAN_1);
    ctx.writeOutcome(
      outcome({ summary: "planned four tasks", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    for (const task of [ALPHA, P, BETA_1, GAMMA]) writeTask(goalDir, task);
    ctx.writeOutcome(outcome({ summary: "filed four tasks" }));
    return fakeTurnResult(req);
  });
  // p parks while alpha merges: the wave-end stall owns the park.
  scriptStallLeave(harness, ["p"]);
  // The blocked ending raises a concern the PM also leaves.
  scriptStallLeave(harness, ["p"]);
  // Wave end can run one more stall turn (concern judgement) than the two
  // park routings above; leave any extra park as well.
  scriptStallLeave(harness, ["p"]);
  harness.script(implementerTurn("alpha.txt"), {
    when: whenTurn({ slug: "alpha", step: "implement" }),
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha is correct",
          verdict: "approve",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "review" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "p needs an owner decision",
          ending: {
            ending: "no-commit",
            why: "blocked",
            note: "p needs an owner decision",
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "p", step: "implement" }) },
  );
  scriptConfirmStopping(harness, "p");
}

function scriptSecondIteration(harness: FakeHarness, goalDir: string): void {
  scriptSecondIterationPart1(harness, goalDir);
  scriptSecondIterationPart2(harness, goalDir);
}

describe("KERNEL0 scenario 7 — plan edit between iterations", () => {
  it("re-reads a changed pending task, keeps a removed one open, adds one, and restores frozen work", async () => {
    const goal = makeGoal();
    try {
      const scope1 = await reReadsChangedPendingTaskKeepsPart1(goal);
      await reReadsChangedPendingTaskKeepsPart2(goal, scope1);
    } finally {
      cleanup(goal);
    }
  });
});

function scriptSecondIterationPart1(harness: FakeHarness, goalDir: string) {
  scriptDigest(harness, goalDir, 2);
  harness.script(
    (req, ctx) => {
      writePlan(goalDir, PLAN_2);
      ctx.writeOutcome(
        outcome({
          summary: "changed beta, dropped gamma, added delta",
          decision: "continue",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      writeTask(goalDir, BETA_2);
      writeTask(goalDir, DELTA);
      fs.appendFileSync(
        path.join(goalDir, "tasks/alpha.md"),
        "\nEdited by the PM.\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "filed the plan change" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  harness.script(
    (req, ctx) => {
      const restored = fs.readFileSync(
        path.join(goalDir, "tasks/alpha.md"),
        "utf8",
      );
      expect(restored).toContain(ARCHIVED_MARKER);
      expect(restored).not.toContain("Edited by the PM.");
      expect(
        fs.readFileSync(path.join(goalDir, "archive/tasks/alpha.md"), "utf8"),
      ).toBe(ALPHA);
      // The failed rung's task writes were rolled back; the retry re-derives them.
      writeTask(goalDir, BETA_2);
      writeTask(goalDir, DELTA);
      ctx.writeOutcome(outcome({ summary: "repair acknowledged" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

function scriptSecondIterationPart2(harness: FakeHarness, goalDir: string) {
  scriptStallJudgedNothing(harness);
  harness.script(
    (req, ctx) => {
      expect(
        fs.readFileSync(path.join(goalDir, "tasks/beta.md"), "utf8"),
      ).toContain("beta2.txt");
      fs.writeFileSync(path.join(req.cwd!, "beta2.txt"), "beta2\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "beta2 created from the changed task",
          changeSummary: "add beta2.txt",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "beta2 is correct",
          verdict: "approve",
          changeSummary: "add beta2.txt",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "review" }) },
  );
  harness.script(implementerTurn("delta.txt"), {
    when: whenTurn({ slug: "delta", step: "implement" }),
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "delta is correct",
          verdict: "approve",
          changeSummary: "add delta.txt",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "delta", step: "review" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
}

async function reReadsChangedPendingTaskKeepsPart1(
  goal: ReturnType<typeof makeGoal>,
) {
  const first = new FakeHarness({ id: "fake" });
  scriptFirstIteration(first, goal.goalDir);
  await expectLaunch(3, goal.repo, first);

  let state = await stateOf(goal.goalDir);
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.p!.status).toBe("parked");
  expect(state.tasks.beta!.status).toBe("pending");
  expect(state.tasks.gamma!.status).toBe("pending");

  const second = new FakeHarness({ id: "fake" });
  scriptSecondIteration(second, goal.goalDir);
  await expectLaunch(0, goal.repo, second, 2);

  state = await stateOf(goal.goalDir);
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.beta!.status).toBe("merged");
  expect(state.tasks.delta!.status).toBe("merged");
  expect(state.tasks.gamma!.status).toBe("pending");
  expect(state.tasks.p!.status).toBe("parked");
  const live = fs.readFileSync(
    path.join(goal.goalDir, "tasks/alpha.md"),
    "utf8",
  );
  expect(live).toContain(ARCHIVED_MARKER);
  expect(live).not.toContain("Edited by the PM.");
  expect(
    fs.readFileSync(path.join(goal.goalDir, "archive/tasks/alpha.md"), "utf8"),
  ).toBe(ALPHA);

  const store = createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  );
  const records = await store.listRecords();
  // Dropping gamma's bullet says nothing: it stays open, with no cancel.
  expect(
    records.find((r) => r.step === "cancel" && r.slug === "gamma"),
  ).toBeUndefined();
  expect(fs.existsSync(path.join(goal.goalDir, "tasks/gamma.md"))).toBe(true);
  const reconcile = records.find((r) => r.step === "pm-reconcile");
  expect(causeText(reconcile?.cause)).toContain(
    'frozen task "alpha" was edited; restored',
  );
  const summary = fs.readFileSync(
    path.join(goal.goalDir, "iterations/2/summary.md"),
    "utf8",
  );
  expect(summary).toContain("pm-reconcile");

  return { summary };
}

async function reReadsChangedPendingTaskKeepsPart2(
  goal: ReturnType<typeof makeGoal>,
  scope: Awaited<ReturnType<typeof reReadsChangedPendingTaskKeepsPart1>>,
) {
  const { summary } = scope;
  expect(summary).toContain("- cancelled: none");
  expect(fs.existsSync(path.join(goal.goalDir, "iterations/2/digest.md"))).toBe(
    true,
  );
  expect(goal.repo.git(["show", "factory/demo:beta2.txt"]).stdout.trim()).toBe(
    "beta2",
  );
}
