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
import { task } from "./helpers.js";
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
  it("accepts a misspelt extra field with a note while keeping the offered schema strict", async () => {
    // No `schema` on a development producer step: the shared base alone, so the
    // kernel must not require the `changeSummary` it would drop.
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          bare: {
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
      const alpha = task("alpha", { flow: "bare" });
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
        ctx.writeOutcome(outcome({ concern: [{ text: "lost" }] }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);
      expect(offered).toMatchObject({ additionalProperties: false });
      expect(harness.calls).toHaveLength(1);
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "implement" && r.actor === "agent",
      );
      expect(record?.repairFindings).toBeUndefined();
      expect(record?.advisories).toEqual([
        "invocation schema: $.concern: unexpected field",
        "invocation schema: $.forward: unexpected field",
      ]);
      expect(record?.outcome).not.toHaveProperty("concern");
      expect(record?.outcome?.status).toBe("done");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("still asks for repair when an extra field accompanies a wrong or missing known field", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          bare: {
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
      const alpha = task("alpha", { flow: "bare" });
      await writeTask(runtime, alpha);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "done\n");
        ctx.writeOutcome({ summary: "missing status", extra: true });
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ extra: true }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);
      expect(harness.calls).toHaveLength(2);
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "implement" && r.actor === "agent",
      );
      expect(record?.repairFindings?.join("\n")).toContain("status");
      expect(record?.repairFindings?.join("\n")).not.toContain("extra");
      expect(record?.advisories).toEqual([
        "invocation schema: $.extra: unexpected field",
        "invocation schema: $.forward: unexpected field",
      ]);
      expect(record?.outcome).not.toHaveProperty("extra");
      expect(record?.outcome?.status).toBe("done");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("accepts a live planreturn outcome carrying a cross-role field, dropping it with a note", async () => {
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
      expect(harness.calls).toHaveLength(1);
      const records = await runtime.store.listRecords();
      const returned = records.find(
        (record) => record.step === PLAN_RETURN_STEP,
      );
      expect(returned?.outcome?.status).toBe("done");
      expect(returned?.outcome).not.toHaveProperty("findings");
      expect(returned?.advisories).toEqual([
        "invocation schema: $.findings: unexpected field",
        "invocation schema: $.forward: unexpected field",
      ]);
      expect(
        records.filter(
          (record) =>
            record.step === PLAN_RETURN_STEP && record.actor === "script",
        ),
      ).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("accepts a live packprep outcome carrying a cross-role field, dropping it with a note", async () => {
    const { repo, goal } = setupFlowRepo();
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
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
      const report = await runPackPreparer(runtime, {
        iteration: 1,
        dataRel: "context-data.json",
      });
      expect(harness.calls).toHaveLength(1);
      expect("failure" in report).toBe(false);
      const record = (await runtime.store.listRecords()).find(
        (entry) => entry.step === PACK_PREP_STEP,
      );
      expect(record?.outcome).not.toHaveProperty("findings");
      expect(record?.advisories).toEqual([
        "invocation schema: $.findings: unexpected field",
        "invocation schema: $.forward: unexpected field",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
