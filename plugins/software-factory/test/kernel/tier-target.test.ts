import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn, stepTarget } from "../../src/kernel/flow-context.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const aliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
  escalation: {
    harness: "expensive",
    model: "fake-escalated",
    effort: "high",
    fallbacks: [{ model: "fake-fallback" }],
    timeouts: { noProgressMs: 123, abortMs: 456 },
  },
};

describe("task tier resolution", () => {
  registerTaskTierResolutionPart1();
  registerTaskTierResolutionPart2();
});

async function runsProducerTierAliasLeavesReviewPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
    expensive: new FakeHarness({ id: "expensive" }),
  });
  const escalated = task("escalated", { tier: "escalation" });
  const plain = task("plain");
  const escalatedState = derive([escalated], [], runtime.configs.process.flows)
    .tasks.escalated!;
  const plainState = derive([plain], [], runtime.configs.process.flows).tasks
    .plain!;

  const escalatedTarget = stepTarget(
    runtime,
    escalated,
    escalatedState,
    "implement",
  );
  expect(escalatedTarget.alias).toBe("escalation");
  // A tier moves the same prompt to another alias; it declares no role.
  expect(escalatedTarget.prompt).toBe("implementer");
  expect(stepTarget(runtime, escalated, escalatedState, "review").alias).toBe(
    "reviewer",
  );
  expect(stepTarget(runtime, plain, plainState, "implement").alias).toBe(
    "implementer",
  );

  // A tier value is an alias name; `default` is no override.
  expect(
    resolveTurn(runtime, "implementer", "implementer", "default").alias,
  ).toBe("implementer");
  expect(
    resolveTurn(runtime, "implementer", "implementer", "escalation"),
  ).toMatchObject({
    alias: "escalation",
    model: { id: "fake-escalated", effort: "high" },
    effort: "high",
    tierOffset: 0,
    // The target carries the raw alias partial; turnTimeouts layers it over the step.
    timeouts: { noProgressMs: 123, abortMs: 456 },
  });

  return { runtime };
}

async function runsProducerTierAliasLeavesReviewPart2(
  scope: Awaited<ReturnType<typeof runsProducerTierAliasLeavesReviewPart1>>,
) {
  const { runtime } = scope;
  const tiers = resolveTurn(
    runtime,
    "implementer",
    "implementer",
    "escalation",
  ).tiers;
  expect(tiers.map((tier) => tier.harness.id)).toEqual([
    "expensive",
    "expensive",
  ]);
  expect(tiers.map((tier) => tier.model)).toEqual([
    { id: "fake-escalated", effort: "high" },
    // The fallback names no effort: the harness default, never inherited.
    { id: "fake-fallback" },
  ]);
}

async function admitsRunsEscalatedImplementTurnPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const fake = new FakeHarness({ id: "fake" });
  const expensive = new FakeHarness({ id: "expensive" });
  expensive.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "escalated\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "implemented on the escalation tier",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  fake.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });

  const runtime = await makeRuntime(repo, goal, { fake, expensive });
  await writeTask(
    runtime,
    task("task", { tier: "escalation", scope: ["task.txt"] }),
  );

  const taskFile = (await runtime.store.listTasks()).find(
    (t) => t.slug === "task",
  )!;
  const initialState = derive([taskFile], [], runtime.configs.process.flows)
    .tasks.task!;
  const admitted = stepTarget(runtime, taskFile, initialState, "implement");
  expect(admitted.harness.id).toBe("expensive");

  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  // Admission and the turn agree: the escalation harness is the one that ran it.
  expect(expensive.calls).toHaveLength(1);
  expect(expensive.calls[0]!.model.id).toBe(admitted.model.id);
  expect(expensive.calls[0]!.effort).toBe("high");
  // The kernel walks the tiers; the adapter sees one model, no chain.
  expect(expensive.calls[0]!.fallbacks).toBeUndefined();

  return { fake, runtime, admitted };
}

async function admitsRunsEscalatedImplementTurnPart2(
  scope: Awaited<ReturnType<typeof admitsRunsEscalatedImplementTurnPart1>>,
) {
  const { fake, runtime, admitted } = scope;
  expect(fake.calls).toHaveLength(2);

  const records = await runtime.store.listRecords();
  const implement = records.find(
    (r) => r.slug === "task" && r.step === "implement",
  )!;
  const review = records.find((r) => r.slug === "task" && r.step === "review")!;
  expect(implement.alias).toBe("escalation");
  expect(implement.model?.id).toBe("fake-escalated");
  expect(implement.session?.harness).toBe(admitted.harness.id);
  expect(review.alias).toBe("reviewer");
  expect(review.model?.id).toBe("fake-review");
}

function registerTaskTierResolutionPart1(): void {
  it("runs the producer on the tier alias and leaves review on the reviewer alias", async () => {
    const { repo, goal } = setupFlowRepo({ aliases });
    try {
      const scope1 = await runsProducerTierAliasLeavesReviewPart1(repo, goal);
      await runsProducerTierAliasLeavesReviewPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("admits and runs the escalated implement turn on the escalation alias", async () => {
    const { repo, goal } = setupFlowRepo({ aliases });
    try {
      const scope1 = await admitsRunsEscalatedImplementTurnPart1(repo, goal);
      await admitsRunsEscalatedImplementTurnPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerTaskTierResolutionPart2(): void {
  it("resumes a fix turn after an escalated implement on the escalation alias", async () => {
    const { repo, goal } = setupFlowRepo({ aliases });
    try {
      const fake = new FakeHarness({ id: "fake" });
      const expensive = new FakeHarness({ id: "expensive" });
      expensive.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "v1",
            changeSummary: "add task.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "needs a fix",
            verdict: "changes",
            changeSummary: "request v2",
          }),
        );
        return fakeTurnResult(req);
      });
      expensive.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "v2",
            changeSummary: "update task.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "approve v2",
          }),
        );
        return fakeTurnResult(req);
      });

      const runtime = await makeRuntime(repo, goal, { fake, expensive });
      await writeTask(
        runtime,
        task("task", { tier: "escalation", scope: ["task.txt"] }),
      );
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(expensive.calls).toHaveLength(2);
      expect(expensive.calls[1]!.session).toBeDefined();
      expect(expensive.calls[1]!.session?.compacted).toBe(true);

      const records = await runtime.store.listRecords();
      const implement = records.filter(
        (r) => r.slug === "task" && r.step === "implement",
      );
      const review = records.filter(
        (r) => r.slug === "task" && r.step === "review",
      );
      expect(expensive.calls[1]!.session?.id).toBe(implement[0]!.session?.id);
      expect(implement.map((r) => r.alias)).toEqual([
        "escalation",
        "escalation",
      ]);
      expect(review.map((r) => r.alias)).toEqual(["reviewer", "reviewer"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}
