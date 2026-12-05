import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { formatCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("KERNEL0 scenario 8 — drain", () => {
  it("stops dispatching at the iteration turn limit, lets in-flight work finish and writes the summary", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall", turns: 1 },
    });
    try {
      const scope1 = await stopsDispatchingAtIterationTurnPart1(repo, goal);
      await stopsDispatchingAtIterationTurnPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drains on the iteration wall limit before dispatching anything", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.limits.iterationWallMs = 0;
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("drained");
      expect(causeText(result.cause)).toContain("wall limit");
      expect(harness.calls.length).toBe(0);
      const records = await runtime.store.listRecords();
      expect(records.filter((r) => r.actor === "agent").length).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

async function stopsDispatchingAtIterationTurnPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "a implemented",
          changeSummary: "a implemented",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "a", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "a approved",
          verdict: "approve",
          changeSummary: "a approved",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "a", step: "review" }) },
  );

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("a", { scope: ["a.txt"] }));
  await writeTask(runtime, task("b", { scope: ["b.txt"] }));
  await writeTask(runtime, task("c", { scope: ["c.txt"] }));

  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(result.reason).toBe("drained");
  expect(causeText(result.cause)).toContain("turn limit 1");
  expect(harness.calls.length).toBe(3);

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.a!.status).toBe("merged");
  expect(state.tasks.a!.turns).toBe(3);
  expect(state.tasks.b!.turns).toBe(0);
  expect(state.tasks.c!.turns).toBe(0);
  expect(
    records.filter((r) => r.slug === "b" && r.actor === "agent").length,
  ).toBe(0);
  expect(
    records.filter((r) => r.slug === "c" && r.actor === "agent").length,
  ).toBe(0);

  return { runtime, records, state };
}

async function stopsDispatchingAtIterationTurnPart2(
  scope: Awaited<ReturnType<typeof stopsDispatchingAtIterationTurnPart1>>,
) {
  const { runtime, state, records } = scope;
  await writeIterationSummary(runtime.store, {
    iteration: 1,
    state,
    records,
    status: "in-progress",
  });
  expect(
    fs.existsSync(path.join(runtime.store.goalDir, "iterations/1/summary.md")),
  ).toBe(true);
}
