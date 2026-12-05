import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  PLAN_REVIEW_STEP,
  runPlanReview,
} from "../../src/kernel/plan-review.js";
import { readProcess, writeProcess } from "../helpers/process-config.js";
import { ALIASES, FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** Two-reviewer pass whose first turn rewrites the reviewer list mid-pass. */
async function midPassReviewers(
  edit: (reviewers: string[]) => string[],
): Promise<{
  reviewers: string[];
  aliases: (string | undefined)[];
  config: readonly string[];
}> {
  const { repo, goal } = setupFlowRepo({
    aliases: ALIASES,
    process: {
      architecture: { reviewers: ["plan-reviewer", "plan-reviewer"] },
    },
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    let edited = false;
    harness.script(
      (req, ctx) => {
        if (!edited) {
          edited = true;
          // Mid-pass edit: the second reviewer's turn runs next.
          const data = readProcess(repo.dir) as {
            architecture: { reviewers: string[] };
          };
          data.architecture.reviewers = edit(data.architecture.reviewers);
          writeProcess(repo.dir, data);
        }
        ctx.writeOutcome(reviewed("reviewed the plan", FINDINGS));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_REVIEW_STEP }), fallback: true },
    );
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const plan = goalPlan(runtime.store.goalDir);
    fs.writeFileSync(plan.path, "# Plan\n\n- alpha\n", "utf8");
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "pack.md"),
      "# Pack\n",
      "utf8",
    );
    const round = await runPlanReview(runtime, {
      iteration: 1,
      packRel: "pack.md",
      plan,
    });
    const records = (await runtime.store.listRecords()).filter(
      (r) => r.step === PLAN_REVIEW_STEP,
    );
    return {
      reviewers: round.reviewers,
      aliases: records.map((r) => r.alias),
      config: runtime.configs.process.architecture.reviewers,
    };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("config reload before plan-review selection", () => {
  it("runs the next plan review on a mid-pass reviewer edit", async () => {
    const pass = await midPassReviewers((reviewers) => {
      reviewers[1] = "plan-reviewer-b";
      return reviewers;
    });
    expect(pass.config).toEqual(["plan-reviewer", "plan-reviewer-b"]);
    expect(pass.reviewers).toEqual(["plan-reviewer", "plan-reviewer-b"]);
    expect(pass.aliases).toEqual(["plan-reviewer", "plan-reviewer-b"]);
  }, 60_000);

  it("skips a reviewer removed mid-pass", async () => {
    const pass = await midPassReviewers((reviewers) => reviewers.slice(0, 1));
    expect(pass.config).toEqual(["plan-reviewer"]);
    expect(pass.reviewers).toEqual(["plan-reviewer"]);
    expect(pass.aliases).toEqual(["plan-reviewer"]);
  }, 60_000);

  it("ignores a reviewer added mid-pass", async () => {
    const pass = await midPassReviewers((reviewers) => [
      ...reviewers,
      "plan-reviewer-b",
    ]);
    expect(pass.config).toEqual([
      "plan-reviewer",
      "plan-reviewer",
      "plan-reviewer-b",
    ]);
    expect(pass.reviewers).toEqual(["plan-reviewer", "plan-reviewer"]);
    expect(pass.aliases).toEqual(["plan-reviewer", "plan-reviewer"]);
  }, 60_000);
});
