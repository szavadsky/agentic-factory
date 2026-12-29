import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("fix-turn no-progress debounce in DAG flows", () => {
  it("gates an edited fix's tree before the next step in a DAG flow", async () => {
    // The empty-fix skip must not swallow the per-step gate a DAG owes
    // every productive turn: an implement fix that edits still gates on
    // its own tree before polish reads it.
    await runDispatchScenario({
      repo: {
        gates: [{ id: "lint", command: "test -f fixed.txt" }],
        process: {
          flows: {
            "dag-fix": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                  after: [],
                },
                {
                  id: "polish",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                  after: ["implement"],
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 2,
                  after: ["polish"],
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { flow: "dag-fix", scope: ["task.txt"] })],
      script: (harness) => {
        let implCount = 0;
        let polishes = 0;
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "lint may be the task's; fix round",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script(
          (req, ctx) => {
            implCount += 1;
            if (implCount === 1) {
              fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "v1",
                  changeSummary: "add task.txt",
                }),
              );
            } else {
              fs.writeFileSync(
                path.join(req.cwd!, "fixed.txt"),
                "fixed\n",
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "fixed",
                  changeSummary: "add fixed.txt",
                }),
              );
            }
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }), fallback: true },
        );
        harness.script(
          (req, ctx) => {
            polishes += 1;
            fs.writeFileSync(
              path.join(req.cwd!, "polish.txt"),
              `polish ${polishes}\n`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: `polish ${polishes}`,
                changeSummary: "polish task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "polish" }), fallback: true },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "approve task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }), fallback: true },
        );
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        const impls = records
          .filter((r) => r.slug === "task" && r.step === "implement")
          .sort((a, b) => a.seq - b.seq);
        expect(impls.length).toBeGreaterThanOrEqual(2);
        const fix = impls[1]!;
        const checks = records
          .filter((r) => r.slug === "task" && r.step === "checks")
          .sort((a, b) => a.seq - b.seq);
        const onFixTree = checks.filter((r) => r.tree === fix.tree);
        expect(onFixTree.length).toBeGreaterThanOrEqual(1);
        expect(onFixTree[0]!.ok).toBe(true);
        expect(onFixTree[0]!.seq).toBeGreaterThan(fix.seq);
        const reviews = records.filter(
          (r) => r.slug === "task" && r.step === "review",
        );
        expect(reviews.length).toBeGreaterThanOrEqual(1);
        expect(onFixTree[0]!.seq).toBeLessThan(reviews[0]!.seq);
      },
    });
  });
});
