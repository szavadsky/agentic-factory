/**
 * Boundary plan-check, plan-review and plan-return turns discard only their
 * own writer's task edits: a task another writer creates or changes during the
 * turn survives the discard-restore, while the turn's own unintended writes
 * are rolled back byte for byte.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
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
import type { KernelRuntime, Outcome } from "../../src/kernel/types.js";
import { causeText, deriveState, task } from "./helpers.js";
import { FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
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

async function setupBoundaryFixture() {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    { prepareIntegrationCheckout: false },
  );
  for (const [name, text] of [
    ["plan.md", "# Plan\n\n- alpha — Alpha.\n- beta — Beta.\n"],
    [PACK_REL, "# Pack\n"],
  ] as const)
    fs.writeFileSync(path.join(runtime.store.goalDir, name), text);
  await writeTask(runtime, task("alpha"));
  await writeTask(runtime, task("beta"));
  const read = (slug: string) =>
    fs.readFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), "utf8");
  return {
    runtime,
    harness,
    alphaBefore: read("alpha"),
    betaBefore: read("beta"),
  };
}

interface Turn {
  name: string;
  step: string;
  reconcileStep: string;
  delivered: () => Outcome;
  run: (runtime: KernelRuntime) => Promise<void>;
}

const TURNS: Turn[] = [
  {
    name: "plan-check",
    step: PLAN_CHECK_STEP,
    reconcileStep: "plan-check-reconcile",
    delivered: () =>
      outcome({
        summary: "architect ruling",
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    run: async (runtime) => {
      const checked = await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state: await deriveState(runtime),
      });
      expect(checked.verdict).toBe("architect");
    },
  },
  {
    name: "plan-review",
    step: PLAN_REVIEW_STEP,
    reconcileStep: "plan-review-reconcile",
    delivered: () => reviewed("reviewed the plan", FINDINGS),
    run: async (runtime) => {
      const round = await runPlanReview(runtime, {
        iteration: 1,
        packRel: PACK_REL,
        plan: goalPlan(runtime.store.goalDir),
      });
      expect(round.reviewers).toEqual(["plan-reviewer"]);
    },
  },
  {
    name: "plan-return",
    step: PLAN_RETURN_STEP,
    reconcileStep: "plan-return-reconcile",
    delivered: () =>
      outcome({
        summary: "marked every finding",
        planReviewMarks: [
          { finding: 1, mark: "helpful" },
          { finding: 2, mark: "helpful" },
        ],
      }),
    run: async (runtime) => {
      await runArchitectReturn(runtime, {
        iteration: 1,
        packRel: PACK_REL,
        plan: goalPlan(runtime.store.goalDir),
        findings: FINDINGS,
        reviewers: ["plan-reviewer"],
      });
    },
  },
];

describe("boundary snapshot writer scope", () => {
  for (const turn of TURNS) {
    it(`keeps concurrent other-writer tasks when a ${turn.name} turn discards its writes`, async () => {
      const { runtime, harness, alphaBefore, betaBefore } =
        await setupBoundaryFixture();
      let edits: ConcurrentEdits | undefined;
      harness.script(
        async (req, ctx) => {
          edits = await writeDuringTurn(runtime, alphaBefore, betaBefore);
          ctx.writeOutcome(turn.delivered());
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: turn.step }) },
      );
      await turn.run(runtime);
      const texts = await runtime.store.tasks.texts();
      expect(texts.has("fresh")).toBe(false);
      expect(texts.get("beta")).toBe(betaBefore);
      expect(texts.get("alpha")).toBe(edits!.alphaText);
      expect(texts.get(REPAIR)).toBe(edits!.repairText);
      const reconcile = (await runtime.store.listRecords()).find(
        (record) => record.step === turn.reconcileStep,
      );
      expect(reconcile?.ok).toBe(false);
      const detail = causeText(reconcile?.cause);
      expect(detail).toContain("fresh");
      expect(detail).toContain("beta");
      expect(detail).not.toContain(REPAIR);
    });
  }
});
