import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { parseRunBudget } from "../../src/core/run-budget.js";
import {
  testDurationsPath,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { shellNativePidCommand } from "../helpers/process.js";
import {
  cleanupFallbackRepos,
  concern,
  expectPidFileDead,
  GATE_COMMAND,
  readLines,
  runDeadlineScenario,
  runGenuineSlowScenario,
  setup,
} from "./dev-cicd-concern-flaky-fallback-helpers.js";
import {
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
afterEach(() => {
  cleanupFallbackRepos();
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
  });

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
  });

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
  });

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
  });

  it("confirms two targets that finish within the deadline together", async () => {
    const { res, runnerLog, summary } = await runDeadlineScenario({
      sleepMs: 900,
      summary: "pkg/test/a.test.ts and pkg/test/b.test.ts flake",
    });

    expect(res.outcome).toBe("temporary workaround");
    expect(summary).toContain("pkg/test/a.test.ts");
    expect(summary).toContain("pkg/test/b.test.ts");
    expect(readLines(runnerLog)).toHaveLength(2);
  });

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
  });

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
  });

  it("confirms a slow re-run over the suite bound strictly inside an unexpired outer budget", async () => {
    const { runnerLog, summary, skipTests } = await runGenuineSlowScenario({
      sleepMs: 3_200,
    });

    expect(summary).toContain("wall over suite bound (3000ms)");
    expect(summary).not.toContain("deadline expired");
    expect(skipTests).toEqual(["pkg/test/a.test.ts"]);
    expect(readLines(runnerLog)).toHaveLength(1);
  });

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
  });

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
  });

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
  });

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
  });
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
    const pidFile = path.join(repo.dir, "pipeline-child.pid");
    const cmd = writePipelineScript(
      repo,
      `${shellNativePidCommand(pidFile)}\nsleep 1\nprintf 'outcome: ok\\nsummary: fixed\\n'\n`,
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
    await expectPidFileDead(pidFile);

    const linux = await runDevPipeline(
      runtime,
      2,
      { ...concern("dev-1", "pipeline flakes"), concernSeq: 2 },
      [],
      "linux",
    );
    expect(linux.outcome).toBe("ok");
    expect(linux.record.cicdPipeline?.summary).toContain("fixed");
  });

  it("passes the computed run budget and durations path to a custom devPipeline", async () => {
    const flowRepo = setupFlowRepo({
      git: false,
      gates: [
        {
          id: "tests",
          command: "cd pkg && bun x --suite fast",
        },
      ],
    });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const observedPath = path.join(repo.dir, "observed-budget.txt");
    const cmd = writePipelineScript(
      repo,
      [
        `printf '%s\\n%s\\n' "$FACTORY_RUN_BUDGET" "$FACTORY_TEST_DURATIONS_PATH" > ${shellQuote(observedPath)}`,
        `printf 'outcome: ok\\nsummary: computed budget\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
      ].join("\n"),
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
    const pkg = path.join(taskWorktreePath(runtime, "dev-1"), "pkg");
    fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "test", "a.test.ts"), "");
    fs.writeFileSync(
      path.join(pkg, "config", "test-suites.json"),
      JSON.stringify({
        suites: [
          {
            name: "fast",
            description: "fixture fast suite",
            hangBoundSec: 60,
            files: ["test/a.test.ts"],
          },
        ],
      }),
    );
    writeTestDurations(testDurationsPath(pkg), {
      version: 1,
      files: {
        "test/a.test.ts": { durationMs: 1, hostSlowdown: 1 },
      },
    });

    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pipeline flakes"),
      [],
      "linux",
    );
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("ok");

    const [budgetLine = "", durationsLine = ""] = fs
      .readFileSync(observedPath, "utf8")
      .trim()
      .split("\n");
    const budget = parseRunBudget(budgetLine);
    expect(budget.parts.find((part) => part.name === "selected")?.value).toBe(
      "1",
    );
    expect(budget.parts.find((part) => part.name === "recorded")?.value).toBe(
      "1",
    );
    expect(budget.limitMs).toBeGreaterThanOrEqual(30_000);
    expect(budget.limitMs).toBeLessThan(900_000);
    expect(durationsLine).toBe(testDurationsPath(pkg));
  });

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
    const runnerPidFile = path.join(repo.dir, "runner-child.pid");
    fs.writeFileSync(
      path.join(runnerDir, "scripts", "run-tests.ts"),
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(runnerPidFile)}, String(process.pid) + "\\n");\nawait Bun.sleep(1_000); // simulation sleep\nprocess.exit(0);\n`,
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
    await expectPidFileDead(runnerPidFile);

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
  });

  it("excludes recorded waits from a custom devPipeline bound and cleans the wait log", async () => {
    const flowRepo = setupFlowRepo({
      git: false,
      gates: [{ id: "tests", command: GATE_COMMAND, timeoutSec: 2 }],
    });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const observed = path.join(repo.dir, "waits-path.txt");
    const budgetModule = pathToFileURL(
      path.resolve(import.meta.dir, "../../src/core/run-budget.ts"),
    ).href;
    const waitScript = [
      `import { beginRunWait } from ${JSON.stringify(budgetModule)};`,
      `await Bun.write(${JSON.stringify(observed)}, process.env.FACTORY_RUN_WAITS_PATH ?? "");`,
      "const end = beginRunWait();",
      "await Bun.sleep(2_600); // simulation work",
      "end();",
      "console.log(`outcome: ok\\nsummary: waited past bound`);",
    ].join("\n");
    const cmd = writePipelineScript(repo, `bun -e ${shellQuote(waitScript)}`, {
      commit: false,
    });
    setDevPipeline(repo, [cmd], { commit: false });
    const runtime = await makeRuntime(
      repo,
      goal,
      {},
      { prepareIntegrationCheckout: false },
    );
    await writeTask(runtime, task("dev-1"));
    fs.mkdirSync(taskWorktreePath(runtime, "dev-1"), { recursive: true });
    const res = await runDevPipeline(
      runtime,
      1,
      concern("dev-1", "pipeline waits"),
      [],
      "linux",
    );
    expect(res.ok).toBe(true);
    const summary = res.record.cicdPipeline?.summary; // why it could not close
    expect([res.outcome, summary]).toEqual(["ok", "waited past bound"]);
    const waitsPath = fs.readFileSync(observed, "utf8").trim();
    expect(waitsPath).not.toBe("");
    expect(fs.existsSync(waitsPath)).toBe(false);
    expect(fs.existsSync(path.dirname(waitsPath))).toBe(false);
  }, 60_000);
});
