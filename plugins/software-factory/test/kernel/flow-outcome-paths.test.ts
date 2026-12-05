import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("one outcome file per flow step", () => {
  it("leaves one outcome file per step for review and review-2", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          "two-reviews": {
            steps: [
              {
                id: "implement",
                prompt: "implementer",
                alias: "implementer",
                outcomePath: "verdicts/implement.yaml",
              },
              {
                id: "review",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
                changeRequests: 0,
              },
              {
                id: "review-2",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
                changeRequests: 0,
              },
            ],
          },
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      // Positional queue: fakeTurnIdentity cannot name the dashed review-2 step.
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "done\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "implemented", changeSummary: "add task.txt" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "approved once",
            verdict: "approve",
            changeSummary: "approve task.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "approved twice",
            verdict: "approve",
            changeSummary: "approve task.txt again",
          }),
        );
        return fakeTurnResult(req);
      });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("task", { flow: "two-reviews", scope: ["task.txt"] }),
      );
      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const reviews = records
        .filter(
          (r) =>
            r.slug === "task" && (r.step === "review" || r.step === "review-2"),
        )
        .sort((a, b) => a.seq - b.seq);
      expect(reviews.map((r) => r.step)).toEqual(["review", "review-2"]);
      expect(reviews.map((r) => r.outcome?.summary)).toEqual([
        "approved once",
        "approved twice",
      ]);
      for (const record of reviews) {
        const dir = runtime.store.records.dir(record);
        expect(
          fs.existsSync(path.join(dir, "outcome", `${record.step}.yaml`)),
        ).toBe(true);
      }
      const implement = records.find(
        (r) => r.slug === "task" && r.step === "implement",
      )!;
      const implementDir = runtime.store.records.dir(implement);
      expect(
        fs.existsSync(path.join(implementDir, "verdicts", "implement.yaml")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(implementDir, "outcome", "implement.yaml")),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
