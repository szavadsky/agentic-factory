import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive-task-reduce.js";
import type { FlowDefinition } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

function validateFlow(iterateAuthor: boolean): Record<string, FlowDefinition> {
  return {
    "implement-review": {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          schema: "implement",
          alias: "implementer",
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
        {
          id: "review2",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
        {
          id: "adjudicate",
          prompt: "adjudicator",
          alias: "reviewer",
          adjudicate: "all",
          iterateAuthor,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

function validateDefinition(iterateAuthor: boolean): FlowDefinition {
  return validateFlow(iterateAuthor)["implement-review"]!;
}

describe("review findings validate: aggregation", () => {
  it("launches the adjudicator when only one review reports findings, carrying both outcomes", async () => {
    let adjudications = 0;
    let adjudicatorPrompt = "";
    await runDispatchScenario({
      repo: { process: { flows: validateFlow(true) } },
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
          (_req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "one finding",
                verdict: "changes",
                findings: ["task.txt:1 needs a guard"],
                changeSummary: "first findings",
              }),
            );
            return fakeTurnResult(_req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (_req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "second clean",
                verdict: "approve",
                changeSummary: "second clean",
              }),
            );
            return fakeTurnResult(_req);
          },
          { when: whenTurn({ step: "review2" }) },
        );
        harness.script(
          (req, ctx) => {
            adjudications += 1;
            adjudicatorPrompt = promptWithFolder(req);
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "merged",
                verdict: "approve",
                findings: [],
                changeSummary: "merge findings",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
      },
      assert: ({ dispatch }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(adjudications).toBe(1);
        expect(adjudicatorPrompt).toContain("task.txt:1 needs a guard");
        expect(adjudicatorPrompt).toContain("second clean");
      },
    });
  });
});

describe("review findings validate: author iteration", () => {
  it("runs one author iteration on surviving findings without spending a review round", async () => {
    const implementPrompts: string[] = [];
    let adjudications = 0;
    let reviewCalls = 0;
    await runDispatchScenario({
      repo: { process: { flows: validateFlow(true) } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        const implement: FakeTurnHandler = (req, ctx) => {
          implementPrompts.push(promptWithFolder(req));
          const version = implementPrompts.length;
          fs.writeFileSync(
            path.join(req.cwd!, "task.txt"),
            `v${version}\n`,
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `v${version}`,
              changeSummary: `write v${version}`,
            }),
          );
          return fakeTurnResult(req);
        };
        harness.script(implement, { when: whenTurn({ step: "implement" }) });
        harness.script(implement, { when: whenTurn({ step: "implement" }) });
        const change: FakeTurnHandler = (_req, ctx) => {
          reviewCalls += 1;
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "review finding",
              verdict: "changes",
              findings: ["task.txt:1 reviewer wants a guard"],
              changeSummary: "review finding",
            }),
          );
          return fakeTurnResult(_req);
        };
        const approve: FakeTurnHandler = (_req, ctx) => {
          reviewCalls += 1;
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "clean",
              verdict: "approve",
              changeSummary: "clean",
            }),
          );
          return fakeTurnResult(_req);
        };
        for (const step of ["review", "review2"]) {
          harness.script(change, { when: whenTurn({ step }) });
          harness.script(approve, { when: whenTurn({ step }) });
        }
        harness.script(
          (req, ctx) => {
            adjudications += 1;
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "adjudicated",
                verdict: "changes",
                findings: ["task.txt:1 merged guard"],
                changeSummary: "merged guard",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
      },
      assert: async ({ dispatch, records, runtime }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(implementPrompts).toHaveLength(2);
        expect(implementPrompts[1]).toContain("task.txt:1 merged guard");
        expect(adjudications).toBe(1);
        expect(reviewCalls).toBe(4);
        const file = (await runtime.store.listTasks()).find(
          (entry) => entry.slug === "task",
        )!;
        const reduced = reduceTask(file, records, validateDefinition(true));
        expect(reduced.round).toBe(2);
        expect(reduced.launches["implement"]?.changeRequests).toBe(1);
        expect(reduced.launches["review"]?.changeRequests ?? 0).toBe(0);
        expect(reduced.launches["review2"]?.changeRequests ?? 0).toBe(0);
      },
    });
  });
});
