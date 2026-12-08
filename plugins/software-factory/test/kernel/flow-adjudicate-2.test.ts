import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { adjudicatedFlow, agentRecords } from "./flow-adjudicate-helpers.js";
import { expectTaskMerged, task } from "./helpers.js";
import { scriptStallLeave, whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("review adjudication", () => {
  it("adjudicates only the last change-bearing review cycle on `last`", async () => {
    await runDispatchScenario({
      repo: { process: { flows: adjudicatedFlow("last") } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({ summary: "v1", changeSummary: "add task.txt" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "request v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        // Round 1 is not the final change-bearing cycle: no adjudicator runs.
        harness.script(
          (req, ctx) => {
            expect(req.prompt).toContain("1. task.txt:1 must say v2");
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
            ctx.writeOutcome(
              outcome({
                summary: "raised to v2",
                changeSummary: "update task.txt to v2",
                replies: [{ finding: 1, reply: "raised to v2" }],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "1. task.txt:1 still reads v2",
                verdict: "changes",
                changeSummary: "flag v2 finding",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (req, ctx) => {
            // The final change-bearing cycle: discard the finding and ship.
            expect(req.prompt).toContain("1. task.txt:1 still reads v2");
            ctx.writeOutcome(
              outcome({
                summary: "finding discarded",
                verdict: "approve",
                changeSummary: "approve task.txt v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
      },
      assert: async ({ dispatch, records, runtime }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(
          agentRecords(records).map((r) => `${r.step} r${r.round}`),
        ).toEqual([
          "implement r1",
          "review r1",
          "implement r2",
          "review r2",
          "adjudicate r2",
        ]);
        await expectTaskMerged(runtime, records);
      },
    });
  }, 60_000);

  it("parks a rejecting adjudicator and keeps the branch unmerged", async () => {
    // Single-strike adjudication: one reject parks, as before the strike budget.
    const flows = adjudicatedFlow("all", { adjudicateRejectStrikes: 1 });
    await runDispatchScenario({
      repo: { process: { flows } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({ summary: "v1", changeSummary: "add task.txt" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "request v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (req, ctx) => {
            expect(req.prompt).toContain("1. task.txt:1 must say v2");
            ctx.writeOutcome(
              outcome({
                summary: "the work must not ship",
                verdict: "reject",
                changeSummary: "reject v1",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, records, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(
          agentRecords(records).map((r) => `${r.step} r${r.round}`),
        ).toEqual(["implement r1", "review r1", "adjudicate r1"]);
        const park = records.find(
          (r) => r.slug === "task" && r.step === "park",
        );
        expect(park?.cause?.kind).toBe("review-rejected");
        expect(state.tasks.task!.status).toBe("parked");
        expect(
          repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
        ).not.toBe(0);
      },
    });
  }, 60_000);
});
