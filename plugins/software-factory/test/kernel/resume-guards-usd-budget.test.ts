import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  ALPHA,
  BETA,
  PLAN,
  goalStore,
  outcome,
  setLimits,
  setupRepo,
  silenceWarn,
} from "./resume-helpers.js";

async function runsInterruptedFirstLaunch(
  s: ReturnType<typeof setupRepo>,
  controller: ReturnType<typeof createDrainController>,
) {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(s.goalDir, "plan.md"), PLAN, "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req, { usage: { costUsd: 1 } });
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(s.taskDir, "alpha.md"), ALPHA, "utf8");
    fs.writeFileSync(path.join(s.taskDir, "beta.md"), BETA, "utf8");
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req, { usage: { costUsd: 1 } });
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
    ctx.writeOutcome(outcome({ summary: "alpha added" }));
    return fakeTurnResult(req, { usage: { costUsd: 1 } });
  });
  first.script((req, ctx) => {
    controller.handleSignal("SIGINT");
    ctx.writeOutcome(
      outcome({ summary: "alpha approved", verdict: "approve" }),
    );
    return fakeTurnResult(req, { usage: { costUsd: 1 } });
  });
  await expectDispatch(130, ["run", "--repo", s.repo.dir, "--goal", "demo"], {
    harnesses: { fake: first },
    signals: controller,
  });

  // Iteration 1 spent $4 across architect, PM, implement and review.
  setLimits(s.repo, "iterationUsd: 1");

  const second = new FakeHarness({ id: "fake" });

  return { second };
}

async function relaunchesUnderExhaustedBudget(
  s: ReturnType<typeof setupRepo>,
  scope: Awaited<ReturnType<typeof runsInterruptedFirstLaunch>>,
) {
  const { second } = scope;
  second.script((req, ctx) => {
    fs.appendFileSync(
      path.join(s.goalDir, "plan.md"),
      "\n## architect edit on relaunch\n",
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "still going", decision: "continue" }));
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no changes" }));
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(outcome({ summary: "beta added" }));
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "beta approved", verdict: "approve" }));
    return fakeTurnResult(req);
  });
  await expectDispatch(
    3,
    ["run", "--repo", s.repo.dir, "--goal", "demo", "--iterations", "1"],
    { harnesses: { fake: second } },
  );

  const store = goalStore(s.goalDir);
  const records = await store.listRecords();
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 2,
    ).length,
  ).toBe(1);
  const beta = records.filter((r) => r.slug === "beta");
  expect(beta.length).toBeGreaterThan(0);
  expect(beta.every((r) => r.iteration === 2)).toBe(true);
}

describe("resume guards — holds and budgets", () => {
  it("an exhausted USD budget sends the relaunch to the boundary", async () => {
    const s = setupRepo();
    const controller = createDrainController();
    const restoreWarn = silenceWarn();
    try {
      const scope1 = await runsInterruptedFirstLaunch(s, controller);
      await relaunchesUnderExhaustedBudget(s, scope1);
    } finally {
      restoreWarn();
      s.repo.cleanup();
    }
  }, 120_000);
});
