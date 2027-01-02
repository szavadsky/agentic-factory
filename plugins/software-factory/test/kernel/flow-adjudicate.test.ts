import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import {
  adjudicatedFlow,
  agentRecords,
  qaReviewAdjudicatedFlow,
  reviewChangesRecord,
} from "./flow-adjudicate-helpers.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("review adjudication", () => {
  it("adjudicates on the review's own change requests, not the shared round", () => {
    // QA's two changes leave the review's first changes at global round 4.
    const flow = qaReviewAdjudicatedFlow();
    const first = reduceTask(
      task("task", { scope: ["task.txt"] }),
      [reviewChangesRecord(1, 4)],
      flow,
    );
    expect(first.phase).toBe("implement");

    const second = reduceTask(
      task("task", { scope: ["task.txt"] }),
      [reviewChangesRecord(1, 4), reviewChangesRecord(2, 6)],
      flow,
    );
    expect(second.phase).toBe("adjudicate");
  });

  it("repairs an adjudicator changes verdict that carries no findings", async () => {
    await runDispatchScenario({
      repo: { process: { flows: adjudicatedFlow("all") } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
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
                ending: { ending: "integrate" },
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "request v2 changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "keep finding 1",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
        harness.script(
          (req, ctx) => {
            expect(promptWithFolder(req)).toContain(
              "verdict changes needs at least one finding",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "keep finding 1",
                findings: ["task.txt:1 must say v2"],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
        harness.script(
          (req, ctx) => {
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 must say v2",
            );
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "raised to v2",
                changeSummary: "update task.txt to v2",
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
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "approve task.txt v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
      },
      assert: ({ dispatch, records }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(
          agentRecords(records).map((r) => `${r.step} r${r.round}`),
        ).toEqual([
          "implement r1",
          "review r1",
          "adjudicate r1",
          "implement r2",
          "review r2",
        ]);
      },
    });
  });

  it("never hands a discarded finding to the implementer or the next review", async () => {
    await runDispatchScenario({
      repo: { process: { flows: adjudicatedFlow("all") } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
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
                ending: { ending: "integrate" },
                summary:
                  "1. task.txt:1 must say v2\n2. task.txt:1 is slop without a rule",
                verdict: "changes",
                changeSummary: "request v2 changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (req, ctx) => {
            // The adjudicator is the only reader of the full review.
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 must say v2",
            );
            expect(promptWithFolder(req)).toContain(
              "2. task.txt:1 is slop without a rule",
            );
            // Finding 2 is taste without a rule: discard it, keep finding 1.
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "keep finding 1",
                findings: ["task.txt:1 must say v2"],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
        harness.script(
          (req, ctx) => {
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 must say v2",
            );
            expect(promptWithFolder(req)).not.toContain(
              "is slop without a rule",
            );
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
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
            // The next review re-judges the adjudicator's findings, not the
            // reviewer's discarded one.
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 must say v2",
            );
            expect(promptWithFolder(req)).not.toContain(
              "is slop without a rule",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "approve task.txt v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
      },
      assert: ({ dispatch, records, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(
          agentRecords(records).map((r) => `${r.step} r${r.round}`),
        ).toEqual([
          "implement r1",
          "review r1",
          "adjudicate r1",
          "implement r2",
          "review r2",
        ]);
        expect(
          records.find((r) => r.slug === "task" && r.step === "adjudicate")
            ?.outcome?.verdict,
        ).toBe("changes");
        expect(state.tasks.task!.status).toBe("merged");
        expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
          "v2",
        );
      },
    });
  });
});
