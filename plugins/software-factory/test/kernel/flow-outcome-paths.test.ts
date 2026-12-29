import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("one outcome file per flow step", () => {
  it("leaves one outcome file per step for review and review-2", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "two-reviews": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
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
      },
      tasks: [task("task", { flow: "two-reviews", scope: ["task.txt"] })],
      script: (harness) => {
        // Positional queue: fakeTurnIdentity cannot name the dashed review-2 step.
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "done\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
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
              ending: { ending: "integrate" },
              summary: "approved twice",
              verdict: "approve",
              changeSummary: "approve task.txt again",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, records, runtime }) => {
        expect(dispatch.reason).toBe("boundary");
        const reviews = records
          .filter(
            (r) =>
              r.slug === "task" &&
              (r.step === "review" || r.step === "review-2"),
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
      },
    });
  });
});
