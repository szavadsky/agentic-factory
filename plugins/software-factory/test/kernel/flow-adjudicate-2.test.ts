import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import { adjudicatedFlow, agentRecords } from "./flow-adjudicate-helpers.js";
import { expectTaskMerged, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("review adjudication", () => {
  it("adjudicates only the last change-bearing review cycle on `last`", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { flows: adjudicatedFlow("last") },
    });
    try {
      const scope1 = await adjudicatesOnlyLastChangeBearingPart1();
      const scope2 = await adjudicatesOnlyLastChangeBearingPart2(
        repo,
        goal,
        scope1,
      );
      await expectTaskMerged(scope2.runtime, scope2.records);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parks a rejecting adjudicator and keeps the branch unmerged", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { flows: adjudicatedFlow("all") },
    });
    try {
      const scope1 = await parksRejectingAdjudicatorKeepsPart1(repo, goal);
      await parksRejectingAdjudicatorKeepsPart2(repo, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

async function parksRejectingAdjudicatorKeepsPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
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

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("task", { scope: ["task.txt"] }));
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  const records = await runtime.store.listRecords();
  expect(agentRecords(records).map((r) => `${r.step} r${r.round}`)).toEqual([
    "implement r1",
    "review r1",
    "adjudicate r1",
  ]);
  const park = records.find((r) => r.slug === "task" && r.step === "park");

  return { runtime, records, park };
}

async function parksRejectingAdjudicatorKeepsPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof parksRejectingAdjudicatorKeepsPart1>>,
) {
  const { park, runtime, records } = scope;
  expect(park?.cause?.kind).toBe("review-rejected");
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("parked");
  expect(
    repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
  ).not.toBe(0);
}

async function adjudicatesOnlyLastChangeBearingPart1() {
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

  return { harness };
}

async function adjudicatesOnlyLastChangeBearingPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  scope: Awaited<ReturnType<typeof adjudicatesOnlyLastChangeBearingPart1>>,
) {
  const { harness } = scope;
  harness.script(
    (req, ctx) => {
      expect(req.prompt).toContain("round: `2` of `3`");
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
      expect(req.prompt).toContain("- round: `2`");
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

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("task", { scope: ["task.txt"] }));
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  const records = await runtime.store.listRecords();
  expect(agentRecords(records).map((r) => `${r.step} r${r.round}`)).toEqual([
    "implement r1",
    "review r1",
    "implement r2",
    "review r2",
    "adjudicate r2",
  ]);

  return { ...scope, runtime, records };
}
