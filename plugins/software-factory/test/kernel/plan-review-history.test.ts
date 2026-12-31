import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { derive } from "../../src/kernel/derive.js";
import { PLAN_RETURN_STEP } from "../../src/kernel/plan-review.js";
import {
  planBulletEditFindings,
  staleClosedFindings,
} from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { TaskStatus } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { ALIASES, installReviewInputs } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("closed plan history", () => {
  closedBulletFindingsTest();
  closedPlanReviewFindingsTest();
  mergedBulletReturnTest();
});

function closedBulletFindingsTest(): void {
  it("flags closed bullets still in full and leaves collapsed and open siblings alone", () => {
    const plan = [
      "# Plan",
      "",
      "- `alpha` — Create alpha.",
      "  Done-when: alpha.txt exists.",
      "- `beta` — merged.",
      "- `gamma` — Create gamma.",
      "- `delta` — merged",
      "- `epsilon` — merged.",
      "  Unknown: leftover detail",
      "- `zeta` — Finish zeta.",
      "  Unknown: zeta detail",
      "- `eta` — finished.",
      "- `theta` — Cancel theta.",
      "  Done-when: theta gone.",
      "- `iota` — cancelled.",
      "",
    ].join("\n");
    const closed = new Map<string, TaskStatus>([
      ["alpha", "merged"],
      ["beta", "merged"],
      ["delta", "merged"],
      ["epsilon", "merged"],
      ["zeta", "finished"],
      ["eta", "finished"],
      ["theta", "cancelled"],
      ["iota", "cancelled"],
    ]);

    expect(staleClosedFindings("plan.md", plan, closed)).toEqual([
      {
        planLine: "plan.md:3 (alpha)",
        finding:
          'merged task "alpha" is still carried in full; collapse it to the one line `- alpha — merged.` and keep its what and done-when in the records',
      },
      {
        planLine: "plan.md:8 (epsilon)",
        finding:
          'merged task "epsilon" is still carried in full; collapse it to the one line `- epsilon — merged.` and keep its what and done-when in the records',
      },
      {
        planLine: "plan.md:10 (zeta)",
        finding:
          'finished task "zeta" is still carried in full; collapse it to the one line `- zeta — finished.` and keep its what and done-when in the records',
      },
      {
        planLine: "plan.md:13 (theta)",
        finding:
          'cancelled task "theta" is still carried in full; collapse it to the one line `- theta — cancelled.` and keep its what and done-when in the records',
      },
    ]);
  });
}

function closedPlanReviewFindingsTest(): void {
  it("raises merged, finished and cancelled bullets from the plan review", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const plan = [
        "# Plan",
        "",
        "- alpha — Create alpha.",
        "  Done-when: alpha.txt exists.",
        "- spike — Answer the spike.",
        "  Done-when: the report exists.",
        "- gone — Retire gone.",
        "  Done-when: gone is retired.",
        "",
      ].join("\n");
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        plan,
        "utf8",
      );
      for (const slug of ["alpha", "spike", "gone"]) {
        fs.writeFileSync(
          path.join(runtime.store.tasksDir, `${slug}.md`),
          simpleTask(slug, `${slug}.txt`),
        );
      }
      await runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "alpha" }),
        { ok: true, commit: "abc123" },
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "finish", { slug: "spike", round: 1 }),
        { ok: true, commit: "def456" },
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "cancel", { slug: "gone", round: 1 }),
        { ok: true },
      );
      const tasks = await runtime.store.listTasks();
      const state = derive(
        tasks,
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );

      const findings = await planBulletEditFindings(runtime, tasks, state);
      expect(findings.map((entry) => entry.planLine)).toEqual([
        "plan.md:3 (alpha)",
        "plan.md:5 (spike)",
        "plan.md:7 (gone)",
      ]);
      expect(findings.map((entry) => entry.finding.split(" task")[0])).toEqual([
        "merged",
        "finished",
        "cancelled",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function mergedBulletReturnTest(): void {
  it("raises a merged bullet still in full on the plan return", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES_WITH_PACK });
    try {
      installReviewInputs(repo);
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, mergedBulletPlan(), "utf8");
      for (const slug of ["alpha", "beta"]) {
        fs.writeFileSync(
          path.join(runtime.store.tasksDir, `${slug}.md`),
          simpleTask(slug, `${slug}.txt`),
        );
      }
      await runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "alpha" }),
        { ok: true, commit: "abc123" },
      );
      let returnPrompt = "";
      scriptMergedBulletFlow(harness, planPath, (prompt) => {
        returnPrompt = prompt;
      });

      const result = await runBoundary(runtime, { relaunch: false });
      expect(result.decision).toBe("continue");
      expect(returnPrompt).toContain("plan.md:3 (alpha)");
      expect(returnPrompt).toContain(
        'merged task "alpha" is still carried in full',
      );
      expect(returnPrompt).not.toContain('merged task "beta"');
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

const ALIASES_WITH_PACK = {
  ...ALIASES,
  digest: { harness: "fake", model: "fake-digest" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** A plan whose merged alpha bullet is still full and whose beta bullet is open. */
function mergedBulletPlan(): string {
  return [
    "# Plan",
    "",
    "- `alpha` — Create alpha.",
    "  Done-when: alpha.txt exists.",
    "- `beta` — Create beta.",
    "  Done-when: beta.txt exists.",
    "",
  ].join("\n");
}

/** Scripts the architect edit, the return on the stale bullet and the PM. */
function scriptMergedBulletFlow(
  harness: FakeHarness,
  planPath: string,
  onReturnPrompt: (prompt: string) => void,
): void {
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(planPath, "\n## beta follows\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "planned beta", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      onReturnPrompt(promptWithFolder(req));
      ctx.writeOutcome(
        outcome({
          summary: "collapsed the merged bullet",
          planReviewMarks: [{ finding: 1, mark: "helpful" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_RETURN_STEP }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}
