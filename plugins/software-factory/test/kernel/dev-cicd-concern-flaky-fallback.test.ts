import { afterEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { recoverCicdConcern } from "../../src/kernel/dev-cicd-flaky.js";
import { runDeclaredTestsGate } from "../../src/kernel/dev-cicd-ledger.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { noBound } from "../helpers/consult-bound.js";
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

describe("dev CI/CD concern flaky declared tests gate", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it.skipIf(process.platform === "win32")(
    "opens a cannot-close emergency repair for a still-red flaky concern instead of an infra stop",
    async () => {
      const flowRepo = setupFlowRepo({
        semaphores: [{ name: "overall", max: 2 }],
        limits: { overallSemaphore: "overall" },
        gates: [{ id: "tests", command: "bash .factory/tests-gate.sh" }],
      });
      reposToClean.push(flowRepo.repo);
      const { repo, goal } = flowRepo;
      const gateLog = path.join(repo.dir, "tests-gate.log");
      const gateCount = path.join(repo.dir, "tests-gate.count");
      repo.writeFile(
        ".factory/tests-gate.sh",
        [
          "#!/usr/bin/env bash",
          "set -u",
          `n=$(cat ${JSON.stringify(gateCount)} 2>/dev/null || echo 0)`,
          `echo "$PWD" >> ${JSON.stringify(gateLog)}`,
          `echo $((n + 1)) > ${JSON.stringify(gateCount)}`,
          'if [ "$n" -eq 0 ]; then',
          '  echo "widget.test.ts: timed out" >&2',
          "  exit 1",
          "fi",
          "exit 0",
        ].join("\n"),
      );
      repo.commit("add tests gate");

      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("dev-1"));
      await writeTask(runtime, task("dev-blocked"));
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "flaky",
        summary: "test/kernel/widget.test.ts times out on a loaded runner",
      });

      let devBlockedRan = false;
      harness.script(
        async (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (slug === "dev-blocked" && step === "implement")
            devBlockedRan = true;
          return handleStandardTaskStep(req, ctx, slug!, step!);
        },
        { fallback: true },
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(res.reason).not.toBe("infra");
      expect(devBlockedRan).toBe(true);
      const worktree = taskWorktreePath(runtime, "dev-1");
      expect(fs.readFileSync(gateLog, "utf8").trim().split("\n")[0]).toBe(
        worktree,
      );
      const records = await runtime.store.listRecords();
      const pipeline = records.find(
        (record) => record.step === DEV_PIPELINE_STEP,
      );
      expect(pipeline?.ok).toBe(true);
      expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
      expect(pipeline?.cicdPipeline?.summary).toContain("still red");
      expect(pipeline?.cicdPipeline?.summary).toContain(
        "; repair task cicd-repair-1",
      );
      const tasks = await runtime.store.listTasks();
      expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(1);
      expect(readSkips(runtime.store.goalDir)).toEqual([]);
      const state = derive(tasks, records, runtime.configs.process.flows);
      expect(state.cicdConcern).toBeUndefined();
      expect(state.tasks["dev-blocked"]?.status).toBe("merged");
      expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
    },
    60_000,
  );
});

const GATE_COMMAND = "bash .factory/tests-gate.sh pkg";

function concern(slug: string, summary: string): OpenDevCicdConcern {
  return {
    concernSeq: 1,
    slug,
    step: "implement",
    kind: "flaky",
    summary,
  };
}

const fallbackRepos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

afterEach(() => {
  for (const repo of fallbackRepos.splice(0)) cleanupFlowRepo(repo);
});

/** A repo whose `tests` gate script logs its cwd and exits `gateExit`. */
async function setup(opts: {
  runnerExit?: number;
  gateExit?: number;
  runnerSleep?: boolean;
  runnerSleepMs?: number;
  tier?: "fast" | "slow";
  runnerStderr?: readonly string[];
  runnerIgnoreSigterm?: boolean;
  gateStderr?: string;
}) {
  const flowRepo = setupFlowRepo({
    gates: [{ id: "tests", command: GATE_COMMAND, tier: opts.tier }],
  });
  fallbackRepos.push(flowRepo.repo);
  const { repo, goal } = flowRepo;
  const runnerLog = path.join(repo.dir, "runner.log");
  const gateLog = path.join(repo.dir, "gate.log");
  repo.writeFile(
    ".factory/tests-gate.sh",
    [
      `echo "$PWD" >> ${JSON.stringify(gateLog)}`,
      ...((opts.gateStderr ?? "gate red") === ""
        ? []
        : [`echo ${JSON.stringify(opts.gateStderr ?? "gate red")} >&2`]),
      `exit ${opts.gateExit ?? 0}`,
      "",
    ].join("\n"),
  );
  if (opts.runnerExit !== undefined) {
    repo.writeFile(
      "pkg/scripts/run-tests.ts",
      [
        ...(opts.runnerIgnoreSigterm
          ? ['process.on("SIGTERM", () => {});']
          : []),
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(runnerLog)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");`,
        (opts.runnerSleepMs ?? (opts.runnerSleep ? 30_000 : 0)) > 0
          ? `await Bun.sleep(${opts.runnerSleepMs ?? (opts.runnerSleep ? 30_000 : 0)});`
          : "",
        ...(opts.runnerStderr ?? ["runner red"]).map(
          (line) => `console.error(${JSON.stringify(line)});`,
        ),
        `process.exit(${opts.runnerExit});`,
      ].join("\n"),
    );
  }
  repo.writeFile("pkg/test/a.test.ts", "// named by the concern\n");
  repo.writeFile("pkg/test/b.test.ts", "// named by the concern\n");
  repo.commit("add runner and tests");
  const runtime = await makeRuntime(repo, goal, {});
  await seedCommittedTask(repo, runtime, "dev-1");
  return { repo, runtime, runnerLog, gateLog };
}

const readLines = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];

async function runDeadlineScenario(opts: {
  kind?: string;
  sleepMs: number;
  runnerExit?: number;
  summary: string;
  windowsTimeoutSec?: number;
  platform?: "windows" | "linux" | "darwin";
  runnerStderr?: readonly string[];
  runnerIgnoreSigterm?: boolean;
}) {
  const { runtime, runnerLog } = await setup({
    runnerExit: opts.runnerExit ?? 0,
    runnerSleepMs: opts.sleepMs,
    ...(opts.runnerStderr ? { runnerStderr: opts.runnerStderr } : {}),
    ...(opts.runnerIgnoreSigterm
      ? { runnerIgnoreSigterm: opts.runnerIgnoreSigterm }
      : {}),
  });
  const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
  gate.timeoutSec = 3;
  if (opts.windowsTimeoutSec !== undefined) {
    gate.windowsTimeoutSec = opts.windowsTimeoutSec;
  }
  const concernForRun: OpenDevCicdConcern =
    opts.kind === "failing" || opts.kind === "too-slow" || opts.kind === "flaky"
      ? {
          concernSeq: 1,
          slug: "dev-1",
          step: "implement",
          kind: opts.kind,
          summary: opts.summary,
        }
      : concern("dev-1", opts.summary);
  const res = await runDevPipeline(
    runtime,
    1,
    concernForRun,
    [],
    opts.platform,
  );
  return {
    runtime,
    res,
    runnerLog,
    summary: res.record.cicdPipeline?.summary ?? "",
  };
}

async function runGenuineSlowScenario(opts: {
  sleepMs: number;
  windowsTimeoutSec?: number;
  platform?: "windows" | "linux" | "darwin";
}) {
  const { runtime, runnerLog } = await setup({
    runnerExit: 0,
    runnerSleepMs: opts.sleepMs,
  });
  const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
  gate.timeoutSec = 3;
  if (opts.windowsTimeoutSec !== undefined) {
    gate.windowsTimeoutSec = opts.windowsTimeoutSec;
  }
  const recovered = await recoverCicdConcern(
    runtime,
    {
      concernSeq: 1,
      slug: "dev-1",
      step: "implement",
      kind: "too-slow",
      summary: "pkg/test/a.test.ts is slow",
    },
    taskWorktreePath(runtime, "dev-1"),
    10,
    {
      iteration: 1,
      ...(opts.platform ? { platform: opts.platform } : {}),
    },
  );
  return {
    runtime,
    recovered,
    runnerLog,
    summary: "error" in recovered ? recovered.error : recovered.summary,
    skipTests: "error" in recovered ? undefined : recovered.skipTests,
  };
}

describe("dev CI/CD concern flaky runner lookup and fallback", () => {
  it("runs the named files through the runner nested at the tests gate's package", async () => {
    const { runtime, runnerLog, gateLog } = await setup({ runnerExit: 0 });
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("temporary workaround");
    const runs = readLines(runnerLog).map((line) => JSON.parse(line));
    expect(runs).toEqual([
      {
        cwd: path.join(taskWorktreePath(runtime, "dev-1"), "pkg"),
        argv: ["test/a.test.ts"],
      },
    ]);
    expect(readLines(gateLog)).toEqual([]);
  }, 60_000);

  it("re-runs the nested runner once more and opens a cannot-close emergency repair for a persistent red", async () => {
    const { runtime, runnerLog } = await setup({ runnerExit: 1 });
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.summary).toContain("still red");
    expect(res.record.cicdPipeline?.summary).toContain(
      "; repair task cicd-repair-1",
    );
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect(readLines(runnerLog)).toHaveLength(2);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "falls back to the declared tests gate when no runner exists",
    async () => {
      const { runtime, gateLog } = await setup({ gateExit: 0 });
      const res = await runDevPipeline(
        runtime,
        1,
        concern("dev-1", "pkg/test/a.test.ts flakes"),
        [],
      );

      expect(res.outcome).toBe("ok");
      expect(res.record.cicdPipeline?.summary).toContain(
        'declared tests gate "tests"',
      );
      expect(readLines(gateLog)).toEqual([taskWorktreePath(runtime, "dev-1")]);
    },
    60_000,
  );

  it("closes a red advisory fallback gate as red, never green", async () => {
    const { runtime } = await setup({ gateExit: 1 });
    for (const gate of runtime.configs.repo.gates) gate.advisory = true;
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.outcome).toBe("cannot close");
    const summary = res.record.cicdPipeline?.summary ?? "";
    expect(summary).toContain("still red");
    expect(summary).toContain("advisory");
    expect(summary).not.toContain(": green");
  }, 60_000);

  it("derives an advisory concern when the repo has neither a runner nor a tests gate", async () => {
    const flowRepo = setupFlowRepo({});
    fallbackRepos.push(flowRepo.repo);
    const runtime = await makeRuntime(flowRepo.repo, flowRepo.goal, {});
    await seedCommittedTask(flowRepo.repo, runtime, "dev-1");
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "widget flakes"),
      [],
    );

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(res.record.cicdPipeline?.summary).toContain(
      "dev-pipeline could not run",
    );
    expect(res.record.cicdPipeline?.summary).toContain(
      "repo declares no tests gate",
    );
  }, 60_000);

  it("stops with an infra error when the raising turn's worktree was removed", async () => {
    const { runtime } = await setup({ runnerExit: 0 });
    fs.rmSync(taskWorktreePath(runtime, "dev-1"), {
      recursive: true,
      force: true,
    });
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.ok).toBe(false);
    expect(res.error).toContain(
      'raising turn worktree does not exist for "dev-1"',
    );
  }, 60_000);

  it("derives an advisory verdict when the re-run times out", async () => {
    const { runtime } = await setup({ runnerExit: 0, runnerSleep: true });
    const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
    gate.timeoutSec = 1;
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(res.record.cicdPipeline?.summary).toContain("timed out after");

    // the killed runner's worktree releases a moment after the wall on Windows, so cleanup must not race the lock
    await Bun.sleep(2_000);
  }, 60_000);
});

describe("dev CI/CD concern confirmation wall", () => {
  it("yields an advisory deadline-expiry verdict when one re-run crosses the wall", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 3_200,
      summary: "pkg/test/a.test.ts flakes",
    });

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).toContain("test/a.test.ts");
    expect(summary).toContain("3s deadline");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("starts no further attempt after the deadline expires", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 3_200,
      runnerExit: 1,
      summary: "pkg/test/a.test.ts flakes",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(readLines(runnerLog)).toHaveLength(1);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("yields an advisory deadline-expiry verdict when a too-slow re-run crosses the wall, starting no second target", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "too-slow",
      sleepMs: 3_200,
      summary: "pkg/test/a.test.ts and pkg/test/b.test.ts are slow",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).toContain("test/a.test.ts");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);

    if (process.platform === "win32") await Bun.sleep(2_000);
  }, 60_000);

  it("yields an advisory deadline-expiry verdict when two short targets exceed the deadline together", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 1_600,
      summary: "pkg/test/a.test.ts and pkg/test/b.test.ts flake",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).toContain("test/b.test.ts");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(2);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("confirms two targets that finish within the deadline together", async () => {
    const { res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 900,
      summary: "pkg/test/a.test.ts and pkg/test/b.test.ts flake",
    });

    expect(res.outcome).toBe("temporary workaround");
    expect(summary).toContain("pkg/test/a.test.ts");
    expect(summary).toContain("pkg/test/b.test.ts");
    expect(readLines(runnerLog)).toHaveLength(2);
  }, 60_000);

  it("yields advisory only when a slow re-run crosses the wall", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "too-slow",
      sleepMs: 3_200,
      summary: "pkg/test/a.test.ts is slow",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).not.toContain("wall over suite bound");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);

    if (process.platform === "win32") await Bun.sleep(2_000);
  }, 60_000);

  it("yields advisory only when a slow re-run crosses the wall under the windows suite bound override", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "too-slow",
      sleepMs: 3_200,
      windowsTimeoutSec: 2,
      platform: "windows",
      summary: "pkg/test/a.test.ts is slow",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).toContain("2s deadline");
    expect(summary).not.toContain("wall over suite bound");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);

    if (process.platform === "win32") await Bun.sleep(2_000);
  }, 60_000);

  it("confirms a slow re-run over the suite bound strictly inside an unexpired outer budget", async () => {
    const { runnerLog, summary, skipTests } = await runGenuineSlowScenario({
      sleepMs: 3_200,
    });

    expect(summary).toContain("wall over suite bound (3000ms)");
    expect(summary).not.toContain("deadline expired");
    expect(skipTests).toEqual(["pkg/test/a.test.ts"]);
    expect(readLines(runnerLog)).toHaveLength(1);
  }, 60_000);

  it("confirms a slow re-run under the windows suite bound strictly inside an unexpired outer budget", async () => {
    const { runnerLog, summary, skipTests } = await runGenuineSlowScenario({
      sleepMs: 2_200,
      windowsTimeoutSec: 2,
      platform: "windows",
    });

    expect(summary).toContain("wall over suite bound (2000ms)");
    expect(summary).not.toContain("deadline expired");
    expect(skipTests).toEqual(["pkg/test/a.test.ts"]);
    expect(readLines(runnerLog)).toHaveLength(1);
  }, 60_000);

  it("yields an advisory deadline-expiry verdict for a no-target full-suite re-run crossing the wall", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 3_200,
      summary: "the suite flakes",
    });

    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("deadline expired");
    expect(summary).toContain("full test suite");
    const runs = readLines(runnerLog).map((line) => JSON.parse(line));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.argv).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);

    if (process.platform === "win32") await Bun.sleep(2_000);
  }, 60_000);

  it("derives an advisory concern without running a slow-tier tests gate", async () => {
    for (const runnerExit of [undefined, 0]) {
      const { runtime, runnerLog, gateLog } = await setup({
        tier: "slow",
        runnerExit,
      });
      const res = await runDevPipeline(
        runtime,
        1,
        concern("dev-1", "pkg/test/a.test.ts flakes"),
        [],
      );

      expect(res.ok).toBe(true);
      expect(res.outcome).toBe("cannot close");
      expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
      expect(res.record.cicdPipeline?.summary).toContain(
        "dev-pipeline could not run",
      );
      expect(res.record.cicdPipeline?.summary).toContain("no fast tests gate");
      expect(readLines(gateLog)).toEqual([]);
      expect(readLines(runnerLog)).toEqual([]);
    }
  }, 120_000);

  it("derives an advisory concern when the tests gate itself cannot run", async () => {
    const { runtime } = await setup({ gateExit: 127 });
    for (const gate of runtime.configs.repo.gates) gate.advisory = true;
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(res.record.cicdPipeline?.summary).toContain(
      "dev-pipeline could not run",
    );
    expect(res.record.cicdPipeline?.summary).toContain(
      'tests gate "tests" could not run',
    );
  }, 60_000);
});

describe("dev CI/CD concern infrastructure classification", () => {
  it("classifies a test-slot refusal as advisory infrastructure, not a red test", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "failing",
      sleepMs: 0,
      runnerExit: 126,
      runnerStderr: ["tests gate: test slot wait exceeded: holder pid 42"],
      summary: "pkg/test/a.test.ts fails",
    });

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("test slot wait exceeded: holder pid 42");
    expect(summary).toContain("could not run");
    expect(summary).not.toContain("skipping");
    expect(summary).not.toContain("also red");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("classifies a launch failure as advisory infrastructure without retrying as red", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "flaky",
      sleepMs: 0,
      runnerExit: 127,
      runnerStderr: ["command not found: turbo"],
      summary: "pkg/test/a.test.ts flakes",
    });

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("could not run");
    expect(summary).toContain("exit 127");
    expect(summary).toContain("also red: command not found: turbo");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("surfaces sweep settlement after the slow threshold as infrastructure, with the actual red separately", async () => {
    const { runtime, runnerLog } = await setup({
      runnerExit: 126,
      runnerSleepMs: 3_150,
      runnerStderr: [
        "actual test red: pkg/test/a.test.ts > boom",
        "tests gate: sweep settlement unresolved: seam cleanup unresolved for seam s",
      ],
    });
    const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
    gate.timeoutSec = 3;

    const recovered = await recoverCicdConcern(
      runtime,
      {
        concernSeq: 1,
        slug: "dev-1",
        step: "implement",
        kind: "too-slow",
        summary: "pkg/test/a.test.ts is slow",
      },
      taskWorktreePath(runtime, "dev-1"),
      10,
      { iteration: 1 },
    );
    expect("error" in recovered).toBe(true);
    if ("error" in recovered) {
      expect(recovered.couldNotStart).toBe(true);
      expect(recovered.error).toContain(
        "sweep settlement unresolved: seam cleanup unresolved for seam s",
      );
      expect(recovered.error).toContain(
        "also red: actual test red: pkg/test/a.test.ts > boom",
      );
    }
    expect(readLines(runnerLog)).toHaveLength(1);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "classifies an unverified termination after the slow threshold as infrastructure",
    async () => {
      const { runtime, runnerLog } = await setup({
        runnerExit: 0,
        runnerSleepMs: 30_000,
        runnerIgnoreSigterm: true,
      });
      const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
      gate.timeoutSec = 3;

      const recovered = await recoverCicdConcern(
        runtime,
        {
          concernSeq: 1,
          slug: "dev-1",
          step: "implement",
          kind: "too-slow",
          summary: "pkg/test/a.test.ts is slow",
        },
        taskWorktreePath(runtime, "dev-1"),
        10,
        { iteration: 1 },
      );
      expect("error" in recovered).toBe(true);
      if ("error" in recovered) {
        expect(recovered.couldNotStart).toBe(true);
        expect(recovered.error).toContain("unverified");
        expect(recovered.error).not.toContain("exceeded suite bound");
      }
      expect(readLines(runnerLog)).toHaveLength(1);

      await Bun.sleep(2_000);
    },
    60_000,
  );

  it("keeps a settled actual red as a temporary workaround with a skip and a repair task", async () => {
    const { runtime, res, summary } = await runDeadlineScenario({
      kind: "failing",
      sleepMs: 0,
      runnerExit: 1,
      runnerStderr: ["actual test red: pkg/test/a.test.ts > boom"],
      summary: "pkg/test/a.test.ts fails",
    });

    expect(res.outcome).toBe("temporary workaround");
    expect(summary).toContain("still red");
    expect(readSkips(runtime.store.goalDir)).toHaveLength(1);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(1);
  }, 60_000);
});

describe("runDeclaredTestsGate infra cause append", () => {
  const runDirect = (runtime: Parameters<typeof runDeclaredTestsGate>[0]) =>
    runDeclaredTestsGate(
      runtime,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      taskWorktreePath(runtime, "dev-1"),
      60_000,
      "tests",
      { iteration: 1 },
    );

  it("appends details.cause to the advisory error when the summary lacks it", async () => {
    const { runtime } = await setup({
      gateExit: 127,
      gateStderr: "turbo: command not found",
    });
    const res = await runDirect(runtime);

    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.couldNotStart).toBe(true);
      expect(res.error).toBe(
        'tests gate "tests" could not run: exit 127; turbo: command not found',
      );
    }
  }, 60_000);

  it("does not duplicate a cause the summary already includes", async () => {
    const { runtime } = await setup({ gateExit: 127, gateStderr: "" });
    const res = await runDirect(runtime);

    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.couldNotStart).toBe(true);
      expect(res.error).toBe('tests gate "tests" could not run: exit 127');
    }
  }, 60_000);

  it("appends the unresolved cleanup cause ahead of the start cause", async () => {
    const { runtime } = await setup({
      gateExit: 127,
      gateStderr: "turbo: command not found",
    });
    const spy = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      const res = await runDirect(runtime);

      expect("error" in res).toBe(true);
      if ("error" in res) {
        expect(res.couldNotStart).toBe(true);
        expect(res.error).toContain("seam cleanup unresolved");
        expect(res.error).not.toContain("turbo: command not found");
      }
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});

describe("dev CI/CD concern pipeline wall", () => {
  const repos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) cleanupFlowRepo(repo);
  });

  it("bounds a custom devPipeline by the tests gate's effective wall on each platform", async () => {
    const flowRepo = setupFlowRepo({
      git: false,
      gates: [
        {
          id: "tests",
          command: GATE_COMMAND,
          timeoutSec: 30,
          windowsTimeoutSec: 0.2,
        },
      ],
    });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const cmd = writePipelineScript(
      repo,
      "sleep 1\nprintf 'outcome: ok\\nsummary: fixed\\n'\n",
      { commit: false },
    );
    setDevPipeline(repo, [cmd], { commit: false });
    const runtime = await makeRuntime(
      repo,
      goal,
      {},
      { prepareIntegrationCheckout: false },
    );
    await writeTask(runtime, task("dev-1"));
    fs.mkdirSync(taskWorktreePath(runtime, "dev-1"), { recursive: true });

    const windows = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pipeline flakes"),
      [],
      "windows",
    );
    expect(windows.ok).toBe(true);
    expect(windows.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(windows.record.cicdPipeline?.summary).toContain(
      "devPipeline command timed out after 0.2s",
    );
    await Bun.sleep(2_000);

    const linux = await runDevPipeline(
      runtime,
      2,
      { ...concern("dev-1", "pipeline flakes"), concernSeq: 2 },
      [],
      "linux",
    );
    expect(linux.outcome).toBe("ok");
    expect(linux.record.cicdPipeline?.summary).toContain("fixed");
  }, 60_000);

  it("confirms named files under the effective wall and keeps the tighter bound timeout", async () => {
    const flowRepo = setupFlowRepo({
      git: false,
      gates: [
        {
          id: "tests",
          command: GATE_COMMAND,
          timeoutSec: 30,
          windowsTimeoutSec: 0.2,
        },
      ],
    });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const runtime = await makeRuntime(
      repo,
      goal,
      {},
      { prepareIntegrationCheckout: false },
    );
    await writeTask(runtime, task("dev-1"));
    const runnerDir = path.join(taskWorktreePath(runtime, "dev-1"), "pkg");
    fs.mkdirSync(path.join(runnerDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(runnerDir, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(runnerDir, "scripts", "run-tests.ts"),
      "await Bun.sleep(1_000);\nprocess.exit(0);\n",
    );
    fs.writeFileSync(path.join(runnerDir, "test", "a.test.ts"), "// named\n");

    const windows = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
      "windows",
    );
    expect(windows.ok).toBe(true);
    expect(windows.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(windows.record.cicdPipeline?.summary ?? "").toMatch(
      /timed out after 0\.\d+s/,
    );
    expect(windows.record.cicdPipeline?.summary).toContain("deadline expired");
    await Bun.sleep(2_000);

    const linux = await runDevPipeline(
      runtime,
      2,
      { ...concern("dev-1", "pkg/test/a.test.ts flakes"), concernSeq: 2 },
      [],
      "linux",
    );
    expect(linux.outcome).toBe("temporary workaround");
    expect(linux.record.cicdPipeline?.summary).toContain(
      "green on attempt 1 of 2",
    );
  }, 60_000);
});
