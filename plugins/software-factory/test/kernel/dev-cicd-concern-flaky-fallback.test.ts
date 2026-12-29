import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPAIR_LEASE_PRIORITY } from "../../src/kernel/next.js";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  cleanupFallbackRepos,
  concern,
  fallbackRepos,
  GATE_COMMAND,
  readLines,
  setup,
} from "./dev-cicd-concern-flaky-fallback-helpers.js";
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
afterEach(() => {
  cleanupFallbackRepos();
});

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
  );
});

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
  });

  it("passes the repair lease priority to the focused runner", async () => {
    const { runtime, runnerPriorityLog } = await setup({ runnerExit: 0 });
    await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );

    expect(readLines(runnerPriorityLog)).toEqual([
      String(REPAIR_LEASE_PRIORITY),
    ]);
  });

  it("passes the repair lease priority to the full-suite runner", async () => {
    const { runtime, runnerPriorityLog } = await setup({ runnerExit: 0 });
    await runDevPipeline(runtime, 1, concern("dev-1", "widget flakes"), []);

    expect(readLines(runnerPriorityLog)).toEqual([
      String(REPAIR_LEASE_PRIORITY),
    ]);
  });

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
  });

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
  });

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
  });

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
  });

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
  });

  it("excludes recorded waits from a focused recovery deadline", async () => {
    const flowRepo = setupFlowRepo({
      git: false,
      gates: [{ id: "tests", command: GATE_COMMAND, timeoutSec: 2 }],
    });
    fallbackRepos.push(flowRepo.repo);
    const runtime = await makeRuntime(
      flowRepo.repo,
      flowRepo.goal,
      {},
      { prepareIntegrationCheckout: false },
    );
    await writeTask(runtime, task("dev-1"));
    const worktree = taskWorktreePath(runtime, "dev-1");
    const runnerPath = path.join(worktree, "pkg/scripts/run-tests.ts");
    const testPath = path.join(worktree, "pkg/test/a.test.ts");
    const observedPath = path.join(
      flowRepo.repo.dir,
      "observed-recovery-wait.txt",
    );
    fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(testPath, "");
    const budgetModule = pathToFileURL(
      path.resolve(import.meta.dir, "../../src/core/run-budget.ts"),
    ).href;
    fs.writeFileSync(
      runnerPath,
      [
        `import fs from "node:fs";`,
        `import { beginRunWait } from ${JSON.stringify(budgetModule)};`,
        `fs.writeFileSync(${JSON.stringify(observedPath)}, process.env.FACTORY_RUN_WAITS_PATH ?? "");`,
        "const end = beginRunWait();",
        "await Bun.sleep(2_600);",
        "end();",
      ].join("\n"),
    );
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      [],
    );
    const summary = res.record.cicdPipeline?.summary; // why it could not close
    expect([res.outcome, summary]).toEqual([
      "temporary workaround",
      expect.stringContaining("green on attempt 1 of 2"),
    ]);
    const waitsPath = fs.readFileSync(observedPath, "utf8").trim();
    expect(waitsPath).not.toBe("");
    expect(fs.existsSync(waitsPath)).toBe(false);
    expect(fs.existsSync(path.dirname(waitsPath))).toBe(false);
  }, 60_000);
});
