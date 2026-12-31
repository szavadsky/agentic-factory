import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  handleStandardTaskStep,
  seedCommittedTask,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const TEST_FILE = "test/kernel/widget.test.ts";

function writePerFileRunner(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  files: Record<string, { exit: number; sleepMs?: number }>,
  log: string,
): void {
  repo.writeFile(
    "scripts/run-tests.ts",
    [
      'import fs from "node:fs";',
      `const rules: Record<string, { exit: number; sleepMs?: number }> = ${JSON.stringify(files)};`,
      `const log = ${JSON.stringify(log)};`,
      "const args = process.argv.slice(2);",
      'fs.appendFileSync(log, args.join(",") + "\\n");',
      "let code = 0;",
      "for (const file of args) {",
      "  const rule = rules[file];",
      "  if (rule?.sleepMs) await Bun.sleep(rule.sleepMs);",
      "  if (rule && rule.exit !== 0) code = rule.exit;",
      "}",
      "process.exit(code);",
    ].join("\n"),
  );
  repo.commit("add per-file runner");
}

async function runAndCheckRepairFlow(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  harness: FakeHarness,
): Promise<{
  skipsWhileRepairing: unknown;
  repairs: Awaited<ReturnType<typeof runtime.store.listTasks>>;
  state: ReturnType<typeof derive>;
}> {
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
  const records = await runtime.store.listRecords();
  const state = derive(tasks, records, runtime.configs.process.flows);
  return { skipsWhileRepairing, repairs, state };
}

describe("CI/CD unblock turn: failing and slow scenarios", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("a failing-test scenario skips only confirmed red files, opens one repair, and its merge empties the skip", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const broken = "test/kernel/broken.test.ts";
    const healthy = "test/kernel/healthy.test.ts";
    repo.writeFile(broken, "// fails on re-run\n");
    repo.writeFile(healthy, "// passes on re-run\n");
    const log = path.join(repo.dir, "failing-runs.log");
    writePerFileRunner(
      repo,
      {
        [broken]: { exit: 1 },
        [healthy]: { exit: 0 },
      },
      log,
    );

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-blocked"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: `${broken} and ${healthy} fail in CI`,
    });

    const { skipsWhileRepairing, repairs, state } = await runAndCheckRepairFlow(
      runtime,
      harness,
    );

    expect(repairs.map((t) => t.slug)).toEqual(["cicd-repair-1"]);
    expect(repairs[0]!.body).toContain(broken);
    expect(repairs[0]!.body).not.toContain(`\`${healthy}\``);
    expect(skipsWhileRepairing).toEqual([
      {
        tests: [broken],
        cause: `${broken} and ${healthy} fail in CI`,
        concernSeq: expect.any(Number),
        repairSlug: "cicd-repair-1",
      },
    ]);
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
    expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
      broken,
      healthy,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "a slow-test scenario skips only files exceeding the suite bound, opens one repair, and its merge empties the skip",
    async () => {
      const flowRepo = setupFlowRepo({
        semaphores: [{ name: "overall", max: 2 }],
        limits: { overallSemaphore: "overall" },
        gates: [
          { id: "tests", command: "true", tier: "slow", timeoutSec: 30 },
          { id: "test", command: "true", timeoutSec: 1.5 },
        ],
      });
      reposToClean.push(flowRepo.repo);
      const { repo, goal } = flowRepo;
      const slow = "test/kernel/slow.test.ts";
      const quick = "test/kernel/quick.test.ts";
      repo.writeFile(slow, "// slow fixture\n");
      repo.writeFile(quick, "// fast fixture\n");
      const log = path.join(repo.dir, "slow-runs.log");
      writePerFileRunner(
        repo,
        {
          [slow]: { exit: 0, sleepMs: 1600 },
          [quick]: { exit: 0 },
        },
        log,
      );

      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("dev-1"));
      await writeTask(runtime, task("dev-blocked"));
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "too-slow",
        summary: `${quick} and ${slow} exceed suite bound`,
      });

      const { skipsWhileRepairing, repairs, state } =
        await runAndCheckRepairFlow(runtime, harness);

      expect(repairs.map((t) => t.slug)).toEqual(["cicd-repair-1"]);
      expect(repairs[0]!.body).toContain(slow);
      expect(repairs[0]!.body).not.toContain(`\`${quick}\``);
      expect(skipsWhileRepairing).toEqual([
        {
          tests: [slow],
          cause: `${quick} and ${slow} exceed suite bound`,
          concernSeq: expect.any(Number),
          repairSlug: "cicd-repair-1",
        },
      ]);
      expect(state.cicdConcern).toBeUndefined();
      expect(state.tasks["dev-blocked"]?.status).toBe("merged");
      expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
      expect(readSkips(runtime.store.goalDir)).toEqual([]);
      expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
        quick,
        slow,
      ]);
    },
  );
});

describe("CI/CD unblock turn: devPipeline temporary workaround and confirmation edges", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("devPipeline temporary workaround on named files skips existing files and opens one repair", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const named = "test/kernel/broken.test.ts";
    const missing = "test/kernel/missing.test.ts";
    repo.writeFile(named, "// broken fixture\n");
    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: temporary workaround\\nsummary: skipping %s and %s until fixed\\n' ${JSON.stringify(named)} ${JSON.stringify(missing)}`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-blocked"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: "CI tests fail on goal branch",
    });

    const { skipsWhileRepairing, repairs, state } = await runAndCheckRepairFlow(
      runtime,
      harness,
    );

    expect(repairs.map((t) => t.slug)).toEqual(["cicd-repair-1"]);
    expect(skipsWhileRepairing).toEqual([
      {
        tests: [named],
        cause: "CI tests fail on goal branch",
        concernSeq: expect.any(Number),
        repairSlug: "cicd-repair-1",
      },
    ]);
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
    expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
  });

  it("devPipeline temporary workaround without named files opens no repair and writes no skip", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    repo.writeFile(TEST_FILE, "// existing fixture\n");
    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: temporary workaround\\nsummary: disabled matrix job temporarily\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "too-slow",
      summary: `${TEST_FILE} mentioned in concern only`,
    });

    const { repairs, state } = await runAndCheckRepairFlow(runtime, harness);

    expect(repairs).toHaveLength(0);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-1"]?.status).toBe("merged");
  });

  it("a slow red that cannot close opens one emergency repair with no skips, and multiple confirmed files reuse it", async () => {
    const flowRepo = setupFlowRepo({
      // The gate timeout is also the shared confirmation deadline for the
      // runner's bun spawns, so it must be generous for the confirmation runs
      // rather than a tight slow-test bound.
      gates: [{ id: "tests", command: "true", timeoutSec: 30 }],
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const redA = "test/kernel/red-a.test.ts";
    const redB = "test/kernel/red-b.test.ts";
    const green = "test/kernel/green.test.ts";
    repo.writeFile(redA, "// red a\n");
    repo.writeFile(redB, "// red b\n");
    repo.writeFile(green, "// green\n");
    const log = path.join(repo.dir, "edge-runs.log");
    writePerFileRunner(
      repo,
      {
        [redA]: { exit: 1 },
        [redB]: { exit: 1 },
        [green]: { exit: 0 },
      },
      log,
    );
    const runtime = await makeRuntime(repo, goal, {});
    await seedCommittedTask(repo, runtime, "dev-1");

    const greenFailing = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 1,
        slug: "dev-1",
        step: "implement",
        kind: "failing",
        summary: `${green} failed`,
      },
      [],
    );
    expect(greenFailing.outcome).toBe("ok");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const fastOk = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 2,
        slug: "dev-1",
        step: "implement",
        kind: "too-slow",
        summary: `${green} was slow`,
      },
      [],
    );
    expect(fastOk.outcome).toBe("ok");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const fastButRed = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 3,
        slug: "dev-1",
        step: "implement",
        kind: "too-slow",
        summary: `${redA} was slow`,
      },
      [],
    );
    expect(fastButRed.outcome).toBe("cannot close");
    const emergencyRepairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(emergencyRepairs).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const twoRed = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 4,
        slug: "dev-1",
        step: "implement",
        kind: "failing",
        summary: `${redA} and ${redB} failed`,
      },
      [],
    );
    expect(twoRed.outcome).toBe("temporary workaround");
    const repairs = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairs.map((t) => t.slug)).toEqual(["cicd-repair-1"]);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [redA, redB],
        cause: `${redA} and ${redB} failed`,
        concernSeq: 4,
        repairSlug: "cicd-repair-1",
      },
    ]);

    const mixedFlaky = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 5,
        slug: "dev-1",
        step: "implement",
        kind: "flaky",
        summary: `${redA} and ${green} flaked`,
      },
      [],
    );
    expect(mixedFlaky.outcome).toBe("temporary workaround");
    const repairsAfterFlaky = (await runtime.store.listTasks()).filter(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairsAfterFlaky.map((t) => t.slug)).toEqual([
      "cicd-repair-1",
      "cicd-repair-2",
    ]);
    expect(repairsAfterFlaky[1]!.body).toContain(green);
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [redA, redB],
        cause: `${redA} and ${redB} failed`,
        concernSeq: 4,
        repairSlug: "cicd-repair-1",
      },
      {
        tests: [green],
        cause: `${redA} and ${green} flaked`,
        concernSeq: 5,
        repairSlug: "cicd-repair-2",
      },
    ]);
  });

  it("devPipeline non-workaround outcomes naming files open no repair, while temporary workaround with YAML tests list does", async () => {
    const flowRepo = setupFlowRepo({});
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    repo.writeFile(TEST_FILE, "// test fixture\n");
    const cmd = writePipelineScript(
      repo,
      [
        'if [ "$FACTORY_CICD_CONCERN_SEQ" = "1" ]; then',
        `  printf 'outcome: fixed\\nsummary: fixed %s\\n' ${JSON.stringify(TEST_FILE)}`,
        "else",
        `  printf 'outcome: temporary workaround\\nsummary: workaround\\ntests:\\n  - %s\\n' ${JSON.stringify(TEST_FILE)}`,
        "fi",
      ].join("\n"),
    );
    setDevPipeline(repo, [cmd]);
    const runtime = await makeRuntime(repo, goal, {});
    await seedCommittedTask(repo, runtime, "dev-1");

    const fixed = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 1,
        slug: "dev-1",
        step: "implement",
        kind: "failing",
        summary: "failed",
      },
      [],
    );
    expect(fixed.outcome).toBe("fixed");
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const workaround = await runDevPipeline(
      runtime,
      1,
      {
        concernSeq: 2,
        slug: "dev-1",
        step: "implement",
        kind: "failing",
        summary: "still failing",
      },
      [],
    );
    expect(workaround.outcome).toBe("temporary workaround");
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "still failing",
        concernSeq: 2,
        repairSlug: "cicd-repair-1",
      },
    ]);
  });
});
