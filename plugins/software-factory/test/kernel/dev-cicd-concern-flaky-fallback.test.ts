import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  handleStandardTaskStep,
  seedCommittedTask,
  seedConcernRaise,
} from "./dev-cicd-dispatch-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern flaky declared tests gate", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it.skipIf(process.platform === "win32")(
    "routes a still-red flaky concern to the architect instead of an infra stop",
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

      let architectRan = false;
      let architectSawRed = false;
      let devBlockedRan = false;
      harness.script(
        async (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (step === "architect") {
            architectRan = true;
            const pack =
              (await runtime.store.iterations.read(1, "context-pack.md")) ?? "";
            architectSawRed =
              pack.includes("architect design needed") &&
              pack.includes("still red");
            fs.writeFileSync(
              path.join(runtime.store.goalDir, "plan.md"),
              "# Plan\n\n- Repair the red test suite.\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                decision: "continue",
                summary: "routed the suite repair",
              }),
            );
            return fakeTurnResult(req);
          }
          if (slug === "dev-blocked" && step === "implement")
            devBlockedRan = true;
          return handleStandardTaskStep(req, ctx, slug!, step!);
        },
        { fallback: true },
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(res.reason).not.toBe("infra");
      expect(architectRan).toBe(true);
      expect(architectSawRed).toBe(true);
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
      expect(pipeline?.cicdPipeline?.outcome).toBe("architect design needed");
      expect(pipeline?.cicdPipeline?.summary).toContain("still red");
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.cicdConcern).toBeUndefined();
      expect(state.tasks["dev-blocked"]?.status).toBe("merged");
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
    needsArchitect: false,
  };
}

describe("dev CI/CD concern flaky runner lookup and fallback", () => {
  const repos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) cleanupFlowRepo(repo);
  });

  /** A repo whose `tests` gate script logs its cwd and exits `gateExit`. */
  async function setup(opts: {
    runnerExit?: number;
    gateExit?: number;
    runnerSleep?: boolean;
    tier?: "fast" | "slow";
  }) {
    const flowRepo = setupFlowRepo({
      gates: [{ id: "tests", command: GATE_COMMAND, tier: opts.tier }],
    });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const runnerLog = path.join(repo.dir, "runner.log");
    const gateLog = path.join(repo.dir, "gate.log");
    repo.writeFile(
      ".factory/tests-gate.sh",
      `echo "$PWD" >> ${JSON.stringify(gateLog)}\necho "gate red" >&2\nexit ${opts.gateExit ?? 0}\n`,
    );
    if (opts.runnerExit !== undefined) {
      repo.writeFile(
        "pkg/scripts/run-tests.ts",
        [
          'import fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runnerLog)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");`,
          opts.runnerSleep ? "await Bun.sleep(30_000);" : "",
          `console.error("runner red");`,
          `process.exit(${opts.runnerExit});`,
        ].join("\n"),
      );
    }
    repo.writeFile("pkg/test/a.test.ts", "// named by the concern\n");
    repo.commit("add runner and tests");
    const runtime = await makeRuntime(repo, goal, {});
    await seedCommittedTask(repo, runtime, "dev-1");
    return { repo, runtime, runnerLog, gateLog };
  }

  const readLines = (file: string): string[] =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];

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

  it("re-runs the nested runner once more and routes a persistent red to the architect", async () => {
    const { runtime, runnerLog } = await setup({ runnerExit: 1 });
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(res.outcome).toBe("architect design needed");
    expect(res.record.cicdPipeline?.summary).toContain("still red");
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

    expect(res.outcome).toBe("architect design needed");
    const summary = res.record.cicdPipeline?.summary ?? "";
    expect(summary).toContain("still red");
    expect(summary).toContain("advisory");
    expect(summary).not.toContain(": green");
  }, 60_000);

  it("derives an advisory concern when the repo has neither a runner nor a tests gate", async () => {
    const flowRepo = setupFlowRepo({});
    repos.push(flowRepo.repo);
    const runtime = await makeRuntime(flowRepo.repo, flowRepo.goal, {});
    await seedCommittedTask(flowRepo.repo, runtime, "dev-1");
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "widget flakes"),
      [],
    );

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("architect design needed");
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
    expect(res.outcome).toBe("architect design needed");
    expect(res.record.cicdPipeline?.outcome).toBe("architect design needed");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(res.record.cicdPipeline?.summary).toContain("timed out after");

    // the killed runner's worktree releases a moment after the wall on Windows, so cleanup must not race the lock
    await Bun.sleep(2_000);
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
      expect(res.outcome).toBe("architect design needed");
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
    expect(res.outcome).toBe("architect design needed");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(res.record.cicdPipeline?.summary).toContain(
      "dev-pipeline could not run",
    );
    expect(res.record.cicdPipeline?.summary).toContain(
      'tests gate "tests" could not run',
    );
  }, 60_000);
});
