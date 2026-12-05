import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  cicdSkipsForArchitect,
  handOrphanedSkipsToArchitect,
  orphanedCicdSkips,
  settleCicdSkips,
  skipAndOpenRepair,
} from "../../src/kernel/cicd-repair.js";
import {
  CICD_ARCHITECT_OWNER,
  CICD_REPAIR_TYPE,
} from "../../src/kernel/cicd-repair-types.js";
import { readSkips, skippedTestFiles } from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { isValidTaskSlug } from "../../src/kernel/tasks.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { handleStandardTaskStep } from "./dev-cicd-dispatch-helpers.js";
import { cause, parked, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const TEST_FILE = "test/kernel/widget.test.ts";
const CAUSE = `${TEST_FILE} times out on a loaded runner`;

function concern(seq: number): OpenDevCicdConcern {
  return {
    concernSeq: seq,
    slug: "dev-1",
    step: "implement",
    kind: "flaky",
    summary: "flaky",
    needsArchitect: false,
  };
}

describe("CI/CD failed repair routes orphaned skips to the architect", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("a parked repair runs one architect consult listing its skips, hands them to plan work, and runs no second consult", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      [TEST_FILE],
      CAUSE,
    );
    await parked(runtime, first, "gates: still red");

    const before = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(orphanedCicdSkips(runtime.store.goalDir, before)).toHaveLength(1);
    expect(cicdSkipsForArchitect(runtime.store.goalDir, before)).toHaveLength(
      1,
    );

    let architectRuns = 0;
    let packWithOrphans = "";
    harness.script(
      async (req, ctx) => {
        const { step } = fakeTurnIdentity(req);
        if (step === "architect") {
          architectRuns += 1;
          packWithOrphans =
            (await runtime.store.iterations.read(1, "context-pack.md")) ?? "";
          fs.writeFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "# Plan\n\n- Fix the skipped test.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ decision: "continue", summary: "planned repair" }),
          );
          return fakeTurnResult(req);
        }
        const { slug, step: taskStep } = fakeTurnIdentity(req);
        if (slug) return handleStandardTaskStep(req, ctx, slug, taskStep!);
        ctx.writeOutcome(outcome({ summary: `${taskStep} done` }));
        return fakeTurnResult(req);
      },
      { fallback: true },
    );

    await runDispatch(runtime, { ...noBound, iteration: 1 });

    expect(architectRuns).toBe(1);
    expect(packWithOrphans).toContain("Orphaned CI/CD skips");
    expect(packWithOrphans).toContain(TEST_FILE);
    expect(packWithOrphans).toContain(CAUSE);
    expect(packWithOrphans).toContain(first);

    const handed = readSkips(runtime.store.goalDir);
    expect(handed).toHaveLength(1);
    expect(handed[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);
    expect(handed[0]?.tests).toEqual([TEST_FILE]);
    expect(handed[0]?.cause).toBe(CAUSE);
    expect(
      skippedTestFiles({
        FACTORY_SKIP_TESTS_PATH: path.join(
          runtime.store.goalDir,
          "cicd-skip.json",
        ),
      }),
    ).toContain(TEST_FILE);

    const afterFirst = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(orphanedCicdSkips(runtime.store.goalDir, afterFirst)).toEqual([]);
    const architectRecords = (await runtime.store.listRecords()).filter(
      (rec) => rec.step === "architect",
    );
    expect(architectRecords).toHaveLength(1);

    await runDispatch(runtime, { ...noBound, iteration: 2 });
    expect(architectRuns).toBe(1);
    expect(
      (await runtime.store.listRecords()).filter(
        (rec) => rec.step === "architect",
      ),
    ).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toHaveLength(1);
  }, 60_000);

  it("a fresh repair re-owns handed skips and its merge clears them", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    const first = await skipAndOpenRepair(
      runtime,
      concern(11),
      [TEST_FILE],
      CAUSE,
    );
    await parked(runtime, first, "gates: still red");
    const parkedState = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    const moved = await handOrphanedSkipsToArchitect(
      runtime.store,
      parkedState,
    );
    expect(moved).toHaveLength(1);
    expect(moved[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);

    const second = await skipAndOpenRepair(
      runtime,
      concern(12),
      [TEST_FILE],
      "same test flakes again",
    );
    expect(second).not.toBe(first);
    const reowned = readSkips(runtime.store.goalDir);
    expect(reowned).toEqual([
      {
        tests: [TEST_FILE],
        cause: "same test flakes again",
        concernSeq: 12,
        repairSlug: second,
      },
    ]);

    await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: second }), {
      ok: true,
    });
    const mergedState = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(mergedState.tasks[second]?.status).toBe("merged");
    await settleCicdSkips(runtime, mergedState);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
  });

  it("re-own happens only for closed owners; an open repair keeps its skips", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    const first = await skipAndOpenRepair(
      runtime,
      concern(21),
      ["a.test.ts"],
      "a flakes",
    );
    const sameWhileOpen = await skipAndOpenRepair(
      runtime,
      concern(22),
      ["a.test.ts"],
      "a flakes again",
    );
    expect(sameWhileOpen).toBe(first);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: ["a.test.ts"],
        cause: "a flakes",
        concernSeq: 21,
        repairSlug: first,
      },
    ]);

    await parked(runtime, first, "gates: still red");
    const second = await skipAndOpenRepair(
      runtime,
      concern(23),
      ["a.test.ts"],
      "a flakes after park",
    );
    expect(second).not.toBe(first);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: ["a.test.ts"],
        cause: "a flakes after park",
        concernSeq: 23,
        repairSlug: second,
      },
    ]);
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs).toHaveLength(2);
  });

  it("a cancelled repair leaves its skips orphaned and handoff keeps them in force", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const skipEnv = {
      FACTORY_SKIP_TESTS_PATH: path.join(
        runtime.store.goalDir,
        "cicd-skip.json",
      ),
    };

    const first = await skipAndOpenRepair(
      runtime,
      concern(31),
      [TEST_FILE],
      CAUSE,
    );
    await runtime.store.appendRecord(scriptMeta(1, "cancel", { slug: first }), {
      ok: true,
      cause: cause("the repair was dropped from the plan"),
    });

    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(state.tasks[first]?.status).toBe("cancelled");

    const orphaned = orphanedCicdSkips(runtime.store.goalDir, state);
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0]?.tests).toEqual([TEST_FILE]);
    expect(orphaned[0]?.cause).toBe(CAUSE);
    expect(orphaned[0]?.repairSlug).toBe(first);
    expect(cicdSkipsForArchitect(runtime.store.goalDir, state)).toHaveLength(1);
    expect(skippedTestFiles(skipEnv)).toContain(TEST_FILE);

    const moved = await handOrphanedSkipsToArchitect(runtime.store, state);
    expect(moved).toHaveLength(1);
    expect(moved[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);

    const handed = readSkips(runtime.store.goalDir);
    expect(handed).toHaveLength(1);
    expect(handed[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);
    expect(handed[0]?.tests).toEqual([TEST_FILE]);
    expect(handed[0]?.cause).toBe(CAUSE);
    expect(skippedTestFiles(skipEnv)).toContain(TEST_FILE);
  });
});

describe("CI/CD plan-owned skips ignore a task slugged cicd-architect", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("neither blocks re-own nor clears plan-owned skips", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    expect(isValidTaskSlug("cicd-architect")).toBe(true);
    expect(isValidTaskSlug(CICD_ARCHITECT_OWNER)).toBe(false);

    const first = await skipAndOpenRepair(
      runtime,
      concern(41),
      [TEST_FILE],
      CAUSE,
    );
    await parked(runtime, first, "gates: still red");
    const parkedState = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    const moved = await handOrphanedSkipsToArchitect(
      runtime.store,
      parkedState,
    );
    expect(moved).toHaveLength(1);
    expect(moved[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);

    await writeTask(runtime, task("cicd-architect"));
    const shadowed = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(shadowed.tasks["cicd-architect"]?.status).toBe("ready");

    const second = await skipAndOpenRepair(
      runtime,
      concern(42),
      [TEST_FILE],
      "same test flakes again",
    );
    expect(second).not.toBe(first);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "same test flakes again",
        concernSeq: 42,
        repairSlug: second,
      },
    ]);

    await parked(runtime, second, "gates: still red");
    const reparked = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    const rehanded = await handOrphanedSkipsToArchitect(
      runtime.store,
      reparked,
    );
    expect(rehanded).toHaveLength(1);
    expect(rehanded[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);

    await runtime.store.appendRecord(
      scriptMeta(1, "merge", { slug: "cicd-architect" }),
      { ok: true },
    );
    const mergedShadow = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(mergedShadow.tasks["cicd-architect"]?.status).toBe("merged");
    await settleCicdSkips(runtime, mergedShadow);

    const kept = readSkips(runtime.store.goalDir);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);
    expect(kept[0]?.tests).toEqual([TEST_FILE]);
    expect(kept[0]?.cause).toBe("same test flakes again");
  });
});
