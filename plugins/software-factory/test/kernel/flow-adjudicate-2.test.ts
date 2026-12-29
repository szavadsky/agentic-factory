import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { adjudicatedFlow, agentRecords } from "./flow-adjudicate-helpers.js";
import { expectTaskMerged, task } from "./helpers.js";
import { scriptStallLeave, whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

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
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 must say v2",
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
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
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
            expect(promptWithFolder(req)).toContain(
              "1. task.txt:1 still reads v2",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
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
  });

  it("parks a rejecting adjudicator and keeps the branch unmerged", async () => {
    // Adjudicator rejects reach the bound on the third cycle.
    const flows = adjudicatedFlow("all", { changeRequests: 5 });
    const cycles = [
      { version: "v1", finding: "1. task.txt:1 must say v2" },
      { version: "v2", finding: "1. task.txt:1 must say v3" },
      { version: "v3", finding: "1. task.txt:1 still reads v3" },
    ];
    await runDispatchScenario({
      repo: { process: { flows } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        cycles.forEach(({ version, finding }, index) => {
          harness.script(
            (req, ctx) => {
              fs.writeFileSync(
                path.join(req.cwd!, "task.txt"),
                `${version}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: version,
                  changeSummary: `write task.txt ${version}`,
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
                  summary: finding,
                  verdict: "changes",
                  changeSummary: `request ${
                    cycles[index + 1]?.version ?? "the final fix"
                  }`,
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "review" }) },
          );
          harness.script(
            (req, ctx) => {
              expect(promptWithFolder(req)).toContain(finding);
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "the work must not ship",
                  verdict: "reject",
                  changeSummary: `reject ${version}`,
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "adjudicate" }) },
          );
        });
        scriptStallLeave(harness, ["task"]);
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
          "adjudicate r2",
          "implement r3",
          "review r3",
          "adjudicate r3",
        ]);
        const park = records.find(
          (r) => r.slug === "task" && r.step === "park",
        );
        expect(park?.cause?.kind).toBe("change-requests-exhausted");
        expect(state.tasks.task!.status).toBe("parked");
        expect(
          repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
        ).not.toBe(0);
      },
    });
  });
});
