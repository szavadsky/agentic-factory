/**
 * Boundary plan-check, plan-review and plan-return turns discard only their
 * own writer's task edits: a task another writer creates or changes during the
 * turn survives the discard-restore, while the turn's own unintended writes
 * are rolled back byte for byte.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { PLAN_CHECK_STEP, runPlanCheck } from "../../src/kernel/plan-check.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  PLAN_RETURN_STEP,
  PLAN_REVIEW_STEP,
  runArchitectReturn,
  runPlanReview,
} from "../../src/kernel/plan-review.js";
import { KERNEL_TASK_WRITER } from "../../src/kernel/task-writer.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { causeText, deriveState, task } from "./helpers.js";
import { FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { createConcurrentRepair, REPAIR } from "./writer-scope-helpers.js";

const PACK_REL = "pack.md";

/** Tasks written or changed by the turn and by another writer during it. */
interface ConcurrentEdits {
  repairText: string;
  alphaText: string;
}

/**
 * Writes while the turn is live: a kernel repair task and a kernel edit of
 * alpha, beside the turn's own new task and edit of beta.
 */
async function writeDuringTurn(
  runtime: KernelRuntime,
  alphaBefore: string,
  betaBefore: string,
): Promise<ConcurrentEdits> {
  const repairText = await createConcurrentRepair(runtime);
  const alphaText = `${alphaBefore}\nKernel edit\n`;
  await runtime.store.tasks.writeText("alpha", alphaText, {
    writer: KERNEL_TASK_WRITER,
  });
  await writeTask(runtime, task("fresh", { source: "concern: 1" }));
  await runtime.store.tasks.writeText("beta", `${betaBefore}\nTurn edit\n`);
  return { repairText, alphaText };
}

async function setupBoundaryFixture(): Promise<{
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  alphaBefore: string;
  betaBefore: string;
}> {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    { prepareIntegrationCheckout: false },
  );
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- alpha — Alpha.\n- beta — Beta.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(runtime.store.goalDir, PACK_REL),
    "# Pack\n",
    "utf8",
  );
  await writeTask(runtime, task("alpha"));
  await writeTask(runtime, task("beta"));
  const alphaBefore = fs.readFileSync(
    path.join(runtime.store.tasksDir, "alpha.md"),
    "utf8",
  );
  const betaBefore = fs.readFileSync(
    path.join(runtime.store.tasksDir, "beta.md"),
    "utf8",
  );
  return { repo, runtime, harness, alphaBefore, betaBefore };
}

async function expectOwnWritesRolledBack(
  runtime: KernelRuntime,
  edits: ConcurrentEdits,
  betaBefore: string,
  reconcileStep: string,
): Promise<void> {
  const texts = await runtime.store.tasks.texts();
  expect(texts.has("fresh")).toBe(false);
  expect(texts.get("beta")).toBe(betaBefore);
  expect(texts.get("alpha")).toBe(edits.alphaText);
  expect(texts.get(REPAIR)).toBe(edits.repairText);
  const reconcile = (await runtime.store.listRecords()).find(
    (record) => record.step === reconcileStep,
  );
  expect(reconcile?.ok).toBe(false);
  const detail = causeText(reconcile?.cause);
  expect(detail).toContain("fresh");
  expect(detail).toContain("beta");
  expect(detail).not.toContain(REPAIR);
}

describe("boundary snapshot writer scope", () => {
  it("keeps concurrent other-writer tasks when a plan-check turn discards its writes", async () => {
    const { repo, runtime, harness, alphaBefore, betaBefore } =
      await setupBoundaryFixture();
    try {
      let edits: ConcurrentEdits | undefined;
      harness.script(
        async (req, ctx) => {
          edits = await writeDuringTurn(runtime, alphaBefore, betaBefore);
          ctx.writeOutcome(
            outcome({
              summary: "architect ruling",
              planCheck: {
                verdict: "architect",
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
      const state = await deriveState(runtime);
      const checked = await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state,
      });
      expect(checked.verdict).toBe("architect");
      expect(edits).toBeDefined();
      await expectOwnWritesRolledBack(
        runtime,
        edits!,
        betaBefore,
        "plan-check-reconcile",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps concurrent other-writer tasks when a plan-review turn discards its writes", async () => {
    const { repo, runtime, harness, alphaBefore, betaBefore } =
      await setupBoundaryFixture();
    try {
      let edits: ConcurrentEdits | undefined;
      harness.script(
        async (req, ctx) => {
          edits = await writeDuringTurn(runtime, alphaBefore, betaBefore);
          ctx.writeOutcome(reviewed("reviewed the plan", FINDINGS));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_REVIEW_STEP }) },
      );
      const round = await runPlanReview(runtime, {
        iteration: 1,
        packRel: PACK_REL,
        plan: goalPlan(runtime.store.goalDir),
      });
      expect(round.reviewers).toEqual(["plan-reviewer"]);
      expect(edits).toBeDefined();
      await expectOwnWritesRolledBack(
        runtime,
        edits!,
        betaBefore,
        "plan-review-reconcile",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps concurrent other-writer tasks when a plan-return turn discards its writes", async () => {
    const { repo, runtime, harness, alphaBefore, betaBefore } =
      await setupBoundaryFixture();
    try {
      let edits: ConcurrentEdits | undefined;
      harness.script(
        async (req, ctx) => {
          edits = await writeDuringTurn(runtime, alphaBefore, betaBefore);
          ctx.writeOutcome(
            outcome({
              summary: "marked every finding",
              planReviewMarks: [
                { finding: 1, mark: "helpful" },
                { finding: 2, mark: "helpful" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_RETURN_STEP }) },
      );
      await runArchitectReturn(runtime, {
        iteration: 1,
        packRel: PACK_REL,
        plan: goalPlan(runtime.store.goalDir),
        findings: FINDINGS,
        reviewers: ["plan-reviewer"],
      });
      expect(edits).toBeDefined();
      await expectOwnWritesRolledBack(
        runtime,
        edits!,
        betaBefore,
        "plan-return-reconcile",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
