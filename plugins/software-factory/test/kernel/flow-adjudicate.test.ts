import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { reduceTask } from "../../src/kernel/derive-task.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  adjudicatedFlow,
  agentRecords,
  qaReviewAdjudicatedFlow,
  reviewChangesRecord,
} from "./flow-adjudicate-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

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
    const { repo, goal } = setupFlowRepo({
      process: { flows: adjudicatedFlow("all") },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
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
          expect(req.prompt).toContain(
            "verdict changes needs at least one finding",
          );
          ctx.writeOutcome(
            outcome({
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
          expect(req.prompt).toContain("1. task.txt:1 must say v2");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({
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
              summary: "approved",
              verdict: "approve",
              changeSummary: "approve task.txt v2",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");

      const records = await runtime.store.listRecords();
      expect(agentRecords(records).map((r) => `${r.step} r${r.round}`)).toEqual(
        [
          "implement r1",
          "review r1",
          "adjudicate r1",
          "implement r2",
          "review r2",
        ],
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("never hands a discarded finding to the implementer or the next review", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { flows: adjudicatedFlow("all") },
    });
    try {
      const scope1 = await neverHandsDiscardedFindingPart1();
      const scope2 = await neverHandsDiscardedFindingPart2(repo, goal, scope1);
      await neverHandsDiscardedFindingPart3(repo, scope2);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

async function neverHandsDiscardedFindingPart1() {
  const harness = new FakeHarness({ id: "fake" });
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
      expect(req.prompt).toContain("round: `1` of `3`");
      ctx.writeOutcome(
        outcome({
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
      expect(req.prompt).toContain("1. task.txt:1 must say v2");
      expect(req.prompt).toContain("2. task.txt:1 is slop without a rule");
      expect(req.prompt).toContain("- round: `1`");
      // Finding 2 is taste without a rule: discard it, keep finding 1.
      ctx.writeOutcome(
        outcome({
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

  return { harness };
}

async function neverHandsDiscardedFindingPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  scope: Awaited<ReturnType<typeof neverHandsDiscardedFindingPart1>>,
) {
  const { harness } = scope;
  harness.script(
    (req, ctx) => {
      expect(req.prompt).toContain("1. task.txt:1 must say v2");
      expect(req.prompt).not.toContain("is slop without a rule");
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
      // The next review re-judges the adjudicator's findings, not the
      // reviewer's discarded one.
      expect(req.prompt).toContain("1. task.txt:1 must say v2");
      expect(req.prompt).not.toContain("is slop without a rule");
      ctx.writeOutcome(
        outcome({
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve task.txt v2",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }) },
  );

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("task", { scope: ["task.txt"] }));
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  const records = await runtime.store.listRecords();

  return { ...scope, runtime, records };
}

async function neverHandsDiscardedFindingPart3(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof neverHandsDiscardedFindingPart2>>,
) {
  const { records, runtime } = scope;
  expect(agentRecords(records).map((r) => `${r.step} r${r.round}`)).toEqual([
    "implement r1",
    "review r1",
    "adjudicate r1",
    "implement r2",
    "review r2",
  ]);
  expect(
    records.find((r) => r.slug === "task" && r.step === "adjudicate")?.outcome
      ?.verdict,
  ).toBe("changes");
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe("v2");
}
