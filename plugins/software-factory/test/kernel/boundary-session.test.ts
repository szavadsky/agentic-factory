import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { formatCause } from "../../src/kernel/cause.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  expectDispatch,
  expectLaunch,
  makeGoal,
  outcome,
  scriptDigest,
  stateOf,
  writePlan,
} from "./e2e-helpers.js";
import { workCalls } from "./fake-defaults.js";
import { causeText } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";

const PLAN = `# Milestone 1

## later
Nothing to dispatch yet; the plan is the architect's.
`;

/**
 * The architect runs on the named harness; the declared edge admits moving its
 * compacted session from `fake` to `other` between launches.
 */
function crossHarnessArchitectRun(architectHarness: string): string {
  return [
    "aliases:",
    `  architect: { harness: ${architectHarness}, model: fake-architect }`,
    "  pm: { harness: fake, model: fake-pm }",
    "  digest: { harness: fake, model: fake-digest }",
    "  intent: { harness: fake, model: fake-intent }",
    "  implementer: { harness: fake, model: fake-impl }",
    "  implementer-b: { harness: fake, model: fake-impl-b }",
    "  researcher: { harness: fake, model: fake-research }",
    "  reviewer: { harness: fake, model: fake-review }",
    "  qa: { harness: fake, model: fake-qa }",
    "  steward: { harness: fake, model: fake-steward }",
    "  plan-checker: { harness: fake, model: fake-check }",
    "  plan-reviewer: { harness: fake, model: fake-plan-review }",
    "  pack-preparer: { harness: fake, model: fake-pack-prep }",
    "portability:",
    "  - { from: fake, to: other }",
    "limits: { iterations: 1, concurrency: { overall: 1 } }",
    "",
  ].join("\n");
}

describe("architect session continuity", () => {
  registerArchitectSessionContinuityPart1();
  registerArchitectSessionContinuityPart2();
});

describe("delivery guard", () => {
  deliveryGuardPart1();
  deliveryGuardPart2();
  deliveryGuardPart3();
});

const PLAN_REVIEW_ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

describe("plan review session hygiene", () => {
  it("starts every plan review fresh, discards its writes, and never blocks on its failure", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: PLAN_REVIEW_ALIASES });
    try {
      const scope1 = await startsEveryPlanReviewFreshDiscardsPart1(repo, goal);
      const scope2 = await startsEveryPlanReviewFreshDiscardsPart2(scope1);
      await startsEveryPlanReviewFreshDiscardsPart3(scope2);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});

async function startsEveryPlanReviewFreshDiscardsPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
  const reviewSessions: (string | undefined)[] = [];

  harness.script((req, ctx) => {
    fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "planned alpha", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script(
    (req, ctx) => {
      reviewSessions.push(req.session?.id);
      fs.writeFileSync(planPath, "# Plan\n\nHACKED\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "alpha needs a test",
          planReview: {
            technical: [],
            planNotes: [{ planLine: "# Plan", finding: "alpha needs a test" }],
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_REVIEW_STEP }) },
  );
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });

  const first = await runBoundary(runtime, { relaunch: false });
  expect(first.decision).toBe("continue");
  expect(fs.readFileSync(planPath, "utf8")).toContain("- alpha");
  const reconciled = (await runtime.store.listRecords()).find(
    (record) => record.step === "plan-review-reconcile",
  );
  expect(reconciled?.ok).toBe(false);

  return { harness, runtime, planPath, reviewSessions, reconciled };
}

async function startsEveryPlanReviewFreshDiscardsPart2(
  scope: Awaited<ReturnType<typeof startsEveryPlanReviewFreshDiscardsPart1>>,
) {
  const { reconciled, harness, planPath, reviewSessions, runtime } = scope;
  expect(causeText(reconciled?.cause)).toContain("plan.md");

  harness.script((req, ctx) => {
    fs.appendFileSync(planPath, "\n## beta\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "planned beta", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script(
    (req, ctx) => {
      reviewSessions.push(req.session?.id);
      return fakeTurnResult(req, {
        stop: { kind: "infra", cause: "quota" },
      });
    },
    { when: whenTurn({ step: PLAN_REVIEW_STEP }) },
  );
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });

  const second = await runBoundary(runtime, {
    relaunch: false,
    iteration: 2,
  });
  expect(second.decision).toBe("continue");
  // The first review left a session on the same alias and cwd; the second
  // still starts de novo.
  expect(reviewSessions).toEqual([undefined, undefined]);
  const records = await runtime.store.listRecords();
  const missing = records.find(
    (record) => record.step === "plan-review-missing" && record.iteration === 2,
  );
  expect(missing?.ok).toBe(false);
  expect(causeText(missing?.cause)).toContain("infrastructure: quota");
  expect(
    records.some(
      (record) =>
        record.step === PLAN_REVIEW_STEP &&
        record.iteration === 2 &&
        record.endedAt,
    ),
  ).toBe(true);

  return { ...scope, records };
}

async function startsEveryPlanReviewFreshDiscardsPart3(
  scope: Awaited<ReturnType<typeof startsEveryPlanReviewFreshDiscardsPart2>>,
) {
  const { records } = scope;
  expect(
    records.some((record) => record.step === "pm" && record.iteration === 2),
  ).toBe(true);
}

function deliveryGuardPart1() {
  it("repairs an architect continue with no plan, then blocks naming the plan", async () => {
    const goal = makeGoal();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "go", decision: "continue" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "still going", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(3, goal.repo, harness);
      const calls = workCalls(harness);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.prompt).toContain("plan edit or stop decision");
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("status: blocked-by-user");
      expect(summary).toContain("plan.md does not exist");
      const records = await createFolderStore(
        goal.goalDir,
        undefined,
        {},
      ).listRecords();
      expect(records.some((r) => r.step === "pm")).toBe(false);
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}

function deliveryGuardPart2() {
  it("repairs an architect continue over an untouched plan, then blocks naming the plan edit", async () => {
    const goal = makeGoal();
    try {
      writePlan(goal.goalDir, PLAN);
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "go", decision: "continue" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "still going", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(3, goal.repo, harness);
      expect(harness.calls).toHaveLength(3);
      expect(harness.calls[2]!.prompt).toContain("plan edit or stop decision");
      expect(harness.calls[2]!.prompt).toContain(
        "is unchanged since the turn started",
      );
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("status: blocked-by-user");
      expect(summary).toContain("is unchanged since the turn started");
      const records = await createFolderStore(
        goal.goalDir,
        undefined,
        {},
      ).listRecords();
      expect(records.some((r) => r.step === "pm")).toBe(false);
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}

function deliveryGuardPart3() {
  it("repairs a front turn with no outcome, then fails the launch naming the deliverable", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { text: "nothing" }));
      harness.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      await expectLaunch(1, goal.repo, harness);
      expect(harness.calls).toHaveLength(2);
      expect(harness.calls[1]!.prompt).toContain(
        "You are the front. Your turn did not deliver its class, task, and pack.",
      );
      const records = await createFolderStore(
        goal.goalDir,
        undefined,
        {},
      ).listRecords();
      expect(records.filter((r) => r.step === "architect")).toEqual([]);
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("front turn ended the launch as infra");
      expect(summary).toContain("missing deliverable: class, task, and pack");
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}

async function storesCompactedRefReDerivesAfterPart1(
  goal: ReturnType<typeof makeGoal>,
) {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    expect(req.prompt).toContain("- turn: `first`");
    writePlan(goal.goalDir, PLAN);
    ctx.writeOutcome(
      outcome({ summary: "planned nothing yet", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });

  await expectLaunch(3, goal.repo, first);
  const store = createFolderStore(goal.goalDir, undefined, {});
  const records = await store.listRecords();
  const architect = records.find((r) => r.step === "architect");
  expect(architect?.session?.compacted).toBe(true);
  expect(first.compactions).toHaveLength(2);
  const sessionId = architect!.session!.id;

  // A hard kill after the records, before the summary: backfill owns it.
  fs.rmSync(path.join(goal.goalDir, "iterations/1/summary.md"));

  const second = new FakeHarness({ id: "fake" });
  scriptDigest(second, goal.goalDir, 2);
  scriptPackPreparer(second, ["paths"]);
  let seenSession: string | undefined;
  second.script((req, ctx) => {
    seenSession = req.session?.id;
    expect(req.session?.compacted).toBe(true);
    expect(req.prompt).toContain("- turn: `relaunch`");
    const pack = fs.readFileSync(
      path.join(goal.goalDir, "iterations/2/context-pack.md"),
      "utf8",
    );
    expect(pack).toContain("iterations/2/digest.md");
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });

  await expectLaunch(0, goal.repo, second);

  return { sessionId, seenSession };
}

async function storesCompactedRefReDerivesAfterPart2(
  goal: ReturnType<typeof makeGoal>,
  scope: Awaited<ReturnType<typeof storesCompactedRefReDerivesAfterPart1>>,
) {
  const { seenSession, sessionId } = scope;
  expect(seenSession).toBe(sessionId);

  const state = await stateOf(goal.goalDir);
  expect(state.goal).toBe("done");
  expect(
    fs.existsSync(path.join(goal.goalDir, "iterations/1/summary.md")),
  ).toBe(true);
  expect(
    fs.readFileSync(path.join(goal.goalDir, "iterations/1/summary.md"), "utf8"),
  ).toContain("stopped-with-debt");
  const digest = fs.readFileSync(
    path.join(goal.goalDir, "iterations/2/digest.md"),
    "utf8",
  );
  expect(digest).toContain("## Cost and turns by role");
  expect(digest).toContain("architect");
  expect(digest).toContain("## Loops");
}

function registerArchitectSessionContinuityPart1(): void {
  it("stores the compacted ref, re-derives it after a restart, and backfills a missing summary", async () => {
    const goal = makeGoal();
    try {
      const scope1 = await storesCompactedRefReDerivesAfterPart1(goal);
      await storesCompactedRefReDerivesAfterPart2(goal, scope1);
    } finally {
      cleanup(goal);
    }
  }, 90_000);

  it("does not resume when the harness says it cannot", async () => {
    const goal = makeGoal();
    try {
      const first = new FakeHarness({ id: "fake" });
      first.script((req, ctx) => {
        writePlan(goal.goalDir, PLAN);
        ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
        return fakeTurnResult(req);
      });
      first.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "nothing to file" }));
        return fakeTurnResult(req);
      });
      await expectLaunch(3, goal.repo, first);

      const second = new FakeHarness({ id: "fake", caps: { resume: false } });
      scriptDigest(second, goal.goalDir, 2);
      second.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        ctx.writeOutcome(outcome({ summary: "de novo", decision: "done" }));
        return fakeTurnResult(req);
      });
      await expectLaunch(0, goal.repo, second);
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}

async function launchFirstCrossHarnessArchitect(
  goal: ReturnType<typeof makeGoal>,
): Promise<void> {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    writePlan(goal.goalDir, PLAN);
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "nothing to file" }));
    return fakeTurnResult(req);
  });
  await expectDispatch(3, ["run", "--repo", goal.repo.dir, "--goal", "demo"], {
    harnesses: { fake: first, other: new FakeHarness({ id: "other" }) },
  });
}

function registerArchitectSessionContinuityPart2(): void {
  it("resumes the architect across a declared portability edge", async () => {
    const goal = makeGoal({ runYaml: crossHarnessArchitectRun("fake") });
    try {
      await launchFirstCrossHarnessArchitect(goal);

      const store = createFolderStore(goal.goalDir, undefined, {});
      const prior = (await store.listRecords()).find(
        (r) => r.step === "architect",
      )?.session;
      expect(prior?.harness).toBe("fake");
      expect(prior?.compacted).toBe(true);

      goal.repo.writeFile(
        ".factory/run.yaml",
        crossHarnessArchitectRun("other"),
      );
      goal.repo.commit("switch architect harness");
      const second = new FakeHarness({ id: "fake" });
      const other = new FakeHarness({ id: "other" });
      scriptDigest(second, goal.goalDir, 2);
      let resumedHarness: string | undefined;
      let resumedId: string | undefined;
      other.script((req, ctx) => {
        resumedHarness = req.session?.harness;
        resumedId = req.session?.id;
        ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
        return fakeTurnResult(req);
      });
      await expectDispatch(
        0,
        ["run", "--repo", goal.repo.dir, "--goal", "demo"],
        { harnesses: { fake: second, other } },
      );

      // The second iteration's architect runs on `other` and continues the
      // compacted session the first iteration recorded on `fake`.
      expect(resumedHarness).toBe("fake");
      expect(resumedId).toBe(prior?.id);
    } finally {
      cleanup(goal);
    }
  }, 90_000);
}
