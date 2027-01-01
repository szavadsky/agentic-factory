import { afterEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import {
  openCicdRepair,
  orphanedCicdSkips,
  settleCicdSkips,
  skipAndOpenRepair,
} from "../../src/kernel/cicd-repair.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { derive } from "../../src/kernel/derive.js";
import { openDevCicdConcern } from "../../src/kernel/dev-cicd.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  writeFocusedRunner,
} from "./dev-cicd-dispatch-helpers.js";
import { parked, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const TEST_FILE = "test/kernel/widget.test.ts";

describe("CI/CD unblock turn: skip list and one repair task", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];
  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  async function flakyScenario() {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    repo.writeFile(TEST_FILE, "// flaky fixture\n");
    writeFocusedRunner(repo, {
      log: path.join(repo.dir, "runs.log"),
      counter: path.join(repo.dir, "runs.count"),
      mode: "red-first",
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-blocked"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: `${TEST_FILE} times out on a loaded runner`,
    });
    return { runtime, harness, repo, goal };
  }

  it("a flaky goal-branch test resumes dev dispatch and opens exactly one repair task whose merge empties the skip", async () => {
    const { runtime, harness } = await flakyScenario();
    let skipsWhileRepairing: unknown;
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (slug?.startsWith("cicd-repair") && step === "implement") {
          skipsWhileRepairing = readSkips(runtime.store.goalDir);
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { iteration: 1 });

    expect(res.reason).not.toBe("infra");
    const tasks = await runtime.store.listTasks();
    const repairs = tasks.filter((t) => t.type === CICD_REPAIR_TYPE);
    expect(repairs.map((t) => t.slug)).toEqual(["cicd-repair-1"]);
    expect(repairs[0]!.body).toContain(TEST_FILE);
    expect(repairs[0]!.body).toContain(`${TEST_FILE} times out`);
    expect(skipsWhileRepairing).toEqual([
      {
        tests: [TEST_FILE],
        cause: `${TEST_FILE} times out on a loaded runner`,
        concernSeq: expect.any(Number),
        repairSlug: "cicd-repair-1",
      },
    ]);
    const records = await runtime.store.listRecords();
    const state = derive(tasks, records, runtime.configs.process.flows);
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
    expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
  });

  it("a different failure during the open repair opens its own repair and keeps its own skips", async () => {
    const { runtime } = await flakyScenario();
    const concern = (concernSeq: number): OpenDevCicdConcern => ({
      concernSeq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky",
    });

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      ["a.test.ts"],
      "a flakes",
    );
    const second = await skipAndOpenRepair(
      runtime,
      concern(2),
      ["b.test.ts"],
      "b flakes",
    );
    const again = await skipAndOpenRepair(
      runtime,
      concern(3),
      ["a.test.ts"],
      "a flakes again",
    );

    expect(second).not.toBe(first);
    expect(again).toBe(first);
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs.map((t) => t.slug)).toEqual([first, second]);
    const ownBrief = repairs.find((t) => t.slug === second)!;
    expect(ownBrief.body).toContain("b.test.ts");
    expect(ownBrief.body).toContain("b flakes");
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: ["a.test.ts"],
        cause: "a flakes",
        concernSeq: 1,
        repairSlug: first,
      },
      {
        tests: ["b.test.ts"],
        cause: "b flakes",
        concernSeq: 2,
        repairSlug: second,
      },
    ]);

    await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: first }), {
      ok: true,
    });
    const merged = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await settleCicdSkips(runtime, merged);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: ["b.test.ts"],
        cause: "b flakes",
        concernSeq: 2,
        repairSlug: second,
      },
    ]);
  });

  it("keeps one repair per failure for a landed fix report and across a restart", async () => {
    const { runtime, repo, goal } = await flakyScenario();
    const concern = (concernSeq: number): OpenDevCicdConcern => ({
      concernSeq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky",
    });

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      ["a.test.ts"],
      "a flakes",
    );
    const second = await skipAndOpenRepair(
      runtime,
      concern(2),
      ["b.test.ts"],
      "b flakes",
    );
    const restarted = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });

    const again = await skipAndOpenRepair(
      restarted,
      concern(3),
      ["a.test.ts"],
      "a flakes from a tree without the fix",
    );
    expect(again).toBe(first);

    await restarted.store.appendRecord(
      scriptMeta(1, "merge", { slug: first }),
      { ok: true },
    );
    const merged = derive(
      await restarted.store.listTasks(),
      await restarted.store.listRecords(),
      restarted.configs.process.flows,
    );
    await settleCicdSkips(restarted, merged);
    expect(readSkips(restarted.store.goalDir)).toEqual([
      {
        tests: ["b.test.ts"],
        cause: "b flakes",
        concernSeq: 2,
        repairSlug: second,
      },
    ]);

    const afterMerge = await skipAndOpenRepair(
      restarted,
      concern(4),
      ["a.test.ts"],
      "a flakes again",
    );
    expect(afterMerge).toBe(first);
    expect(readSkips(restarted.store.goalDir)).toEqual([
      {
        tests: ["b.test.ts"],
        cause: "b flakes",
        concernSeq: 2,
        repairSlug: second,
      },
      {
        tests: ["a.test.ts"],
        cause: "a flakes again",
        concernSeq: 4,
        repairSlug: first,
        requestedAfterMerge: true,
      },
    ]);
    const repairs = (await restarted.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs.map((t) => t.slug)).toEqual([first, second]);
  });

  it("reuses a repair task that predates the index", async () => {
    const { runtime } = await flakyScenario();
    await writeTask(runtime, {
      ...task("cicd-repair-1"),
      title: "Repair the tests the CI/CD unblock turn skipped (flaky)",
      type: CICD_REPAIR_TYPE,
      source: "cicd-concern 1",
      body: `- \`${TEST_FILE}\`\n\nCause: flaky\n`,
    });
    const concern = (concernSeq: number): OpenDevCicdConcern => ({
      concernSeq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky",
    });

    const slug = await skipAndOpenRepair(
      runtime,
      concern(2),
      [TEST_FILE],
      "flaky",
    );
    expect(slug).toBe("cicd-repair-1");
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.slug).toBe("cicd-repair-1");
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "flaky",
        concernSeq: 2,
        repairSlug: "cicd-repair-1",
      },
    ]);
  });

  it("a repair that parks keeps its skip entries as orphans for the escalation handoff", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const concern = (concernSeq: number): OpenDevCicdConcern => ({
      concernSeq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky",
    });

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      [TEST_FILE],
      "flaky",
    );
    await parked(runtime, first, "gates: still red");

    const tasks = await runtime.store.listTasks();
    const records = await runtime.store.listRecords();
    const state = derive(tasks, records, runtime.configs.process.flows);
    expect(state.tasks[first]?.status).toBe("parked");
    expect(state.tasks[first]?.status).not.toBe("merged");

    await settleCicdSkips(runtime, state);
    const skips = readSkips(runtime.store.goalDir);
    expect(skips).toHaveLength(1);
    expect(skips[0]?.repairSlug).toBe(first);
    expect(orphanedCicdSkips(runtime.store.goalDir, state)).toHaveLength(1);

    expect(openDevCicdConcern(tasks, records)).toBeUndefined();
    expect(state.cicdConcern).toBeUndefined();

    const second = await skipAndOpenRepair(
      runtime,
      concern(2),
      ["other.test.ts"],
      "other flakes",
    );
    expect(second).not.toBe(first);
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs).toHaveLength(2);
  });

  it("openCicdRepair opens exactly one emergency repair and writes no skip entries", async () => {
    const { runtime } = await flakyScenario();
    const cause = "emergency cause detail";
    const first = await openCicdRepair(runtime, {
      concernSeq: 99,
      kind: "failing",
      cause,
    });
    const second = await openCicdRepair(runtime, {
      concernSeq: 100,
      kind: "failing",
      cause,
    });

    expect(second).toBe(first);
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.slug).toBe(first);
    expect(repairs[0]!.title).toBe(
      "Repair or quarantine the CI/CD problem (failing)",
    );
    expect(repairs[0]!.source).toBe("cicd-concern 99");
    expect(repairs[0]!.body).toContain(cause);
    expect(repairs[0]!.body).toContain("quarantine");
    expect(repairs[0]!.body).toContain("no tests were skipped");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
  });
});
