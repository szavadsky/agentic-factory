import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { PACK_PREP_STEP, runPackPreparer } from "../../src/kernel/pack-prep.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  PLAN_RETURN_STEP,
  runArchitectReturn,
} from "../../src/kernel/plan-review.js";
import { causeText, task } from "./helpers.js";
import { folderOf } from "./launch-folder-helpers.js";
import { FINDINGS } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("kernel step role schemas", () => {
  it("asks a step with no schema to repair a misspelt field, naming it", async () => {
    // No `schema` on a development producer step: the shared base alone, so the
    // kernel must not require the `changeSummary` it would refuse.
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          "implement-review": {
            steps: [
              { id: "implement", prompt: "implementer", alias: "implementer" },
            ],
          },
        },
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const alpha = task("alpha");
      await writeTask(runtime, alpha);
      let offered: unknown;
      harness.script((req, ctx) => {
        offered = parseYaml(
          fs.readFileSync(
            path.join(
              folderOf(req.prompt),
              "steps/implement/schemas/outcome.schema.yaml",
            ),
            "utf8",
          ),
        );
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "done\n");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            concern: [{ text: "lost" }],
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ ending: { ending: "integrate" } }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);
      expect(offered).toMatchObject({ additionalProperties: false });
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "implement" && r.actor === "agent",
      );
      expect(record?.repairFindings?.join("\n")).toContain('"concern"');
      expect(record?.outcome?.ending).toEqual({ ending: "integrate" });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a live planreturn outcome carrying a cross-role field", async () => {
    const { repo, goal } = setupFlowRepo();
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- alpha\n",
        "utf8",
      );
      const packRel = contextPackRelPath(1);
      const packPath = path.join(runtime.store.goalDir, packRel);
      fs.mkdirSync(path.dirname(packPath), { recursive: true });
      fs.writeFileSync(packPath, "# Pack\n", "utf8");
      // Valid marks, but a review-only field the strict return schema refuses.
      // `validate` only polices decision and verdict, so only the live
      // outcomeSchema can reject this delivery.
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "marked every finding",
              planReviewMarks: [
                { finding: 1, mark: "helpful" },
                { finding: 2, mark: "helpful" },
              ],
              findings: ["the plan repeats itself"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_RETURN_STEP }), fallback: true },
      );
      await runArchitectReturn(runtime, {
        iteration: 1,
        packRel,
        plan: goalPlan(runtime.store.goalDir),
        findings: FINDINGS,
        reviewers: ["plan-reviewer"],
      });
      expect(harness.calls.length).toBeGreaterThan(1);
      const records = await runtime.store.listRecords();
      expect(
        records.find((record) => record.step === PLAN_RETURN_STEP)?.outcome
          ?.status,
      ).toBe("failed");
      const missing = records.find(
        (record) => record.step === "plan-return-missing",
      );
      expect(missing?.ok).toBe(false);
      expect(causeText(missing?.cause)).toContain("findings");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a live packprep outcome carrying a cross-role field", async () => {
    const { repo, goal } = setupFlowRepo();
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      // `findings` is a review field the packprep schema does not take. Each refused
      // delivery consumes one explicit script, so the repair asks and the
      // fallback aliases get the same stray field instead of the default.
      for (let attempt = 0; attempt < 8; attempt++) {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "prepared",
                findings: ["stray review field"],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: PACK_PREP_STEP }) },
        );
      }
      const report = await runPackPreparer(runtime, {
        iteration: 1,
        dataRel: "context-data.json",
      });
      expect(harness.calls.length).toBeGreaterThan(0);
      expect("failure" in report).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
