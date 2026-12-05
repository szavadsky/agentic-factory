import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive-task-reduce.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { FlowDefinition } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function validateFlow(iterateAuthor: boolean): Record<string, FlowDefinition> {
  return {
    "implement-review": {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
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
    const { repo, goal } = setupFlowRepo({
      process: { flows: validateFlow(true) },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let adjudications = 0;
      let adjudicatorPrompt = "";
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
        (_req, ctx) => {
          ctx.writeOutcome(
            outcome({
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
          adjudicatorPrompt = req.prompt;
          ctx.writeOutcome(
            outcome({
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
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");
      expect(adjudications).toBe(1);
      expect(adjudicatorPrompt).toContain("task.txt:1 needs a guard");
      expect(adjudicatorPrompt).toContain("second clean");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("review findings validate: author iteration", () => {
  it("runs one author iteration on surviving findings without spending a review round", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { flows: validateFlow(true) },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const implementPrompts: string[] = [];
      let adjudications = 0;
      let reviewCalls = 0;
      const implement: FakeTurnHandler = (req, ctx) => {
        implementPrompts.push(req.prompt);
        const version = implementPrompts.length;
        fs.writeFileSync(
          path.join(req.cwd!, "task.txt"),
          `v${version}\n`,
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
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
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");
      expect(implementPrompts).toHaveLength(2);
      expect(implementPrompts[1]).toContain("task.txt:1 merged guard");
      expect(adjudications).toBe(1);
      expect(reviewCalls).toBe(4);
      const records = await runtime.store.listRecords();
      const file = (await runtime.store.listTasks()).find(
        (entry) => entry.slug === "task",
      )!;
      const reduced = reduceTask(file, records, validateDefinition(true));
      expect(reduced.round).toBe(2);
      expect(reduced.launches["implement"]?.changeRequests).toBe(1);
      expect(reduced.launches["review"]?.changeRequests ?? 0).toBe(0);
      expect(reduced.launches["review2"]?.changeRequests ?? 0).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
