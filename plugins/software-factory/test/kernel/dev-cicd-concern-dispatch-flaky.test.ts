import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { openDevCicdConcern } from "../../src/kernel/dev-cicd.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  writeFocusedRunner,
} from "./dev-cicd-dispatch-helpers.js";
import { noBound, rec, script, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern kernel flaky recovery", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  function expectPrivateReports(lines: string[], worktree: string): void {
    for (const line of lines) {
      const report = line.split("|")[2] ?? "";
      expect(report).not.toBe("");
      expect(report.startsWith(`${worktree}${path.sep}`)).toBe(false);
      expect(
        path.resolve(report).startsWith(`${path.resolve(worktree)}${path.sep}`),
      ).toBe(false);
      expect(fs.existsSync(path.dirname(report))).toBe(false);
    }
  }

  it("re-runs the named tests in the raising worktree and continues once they pass", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const log = path.join(repo.dir, "focused-runs.log");
    const counter = path.join(repo.dir, "focused-runs.count");
    repo.writeFile("test/kernel/widget.test.ts", "// flaky fixture\n");
    writeFocusedRunner(repo, { log, counter, mode: "red-first" });

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-blocked"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: "test/kernel/widget.test.ts times out on a loaded runner",
    });
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });

    expect(res.reason).not.toBe("infra");
    const worktree = taskWorktreePath(runtime, "dev-1");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines.map((line) => line.split("|").slice(0, 2).join("|"))).toEqual([
      `${worktree}|test/kernel/widget.test.ts`,
      `${worktree}|test/kernel/widget.test.ts`,
    ]);
    expectPrivateReports(lines, worktree);
    const records = await runtime.store.listRecords();
    const raise = records.find(
      (record) => record.slug === "dev-1" && record.step === "implement",
    );
    const pipeline = records.find(
      (record) => record.step === DEV_PIPELINE_STEP,
    );
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline).toEqual({
      concernSeq: raise!.seq,
      kind: "flaky",
      outcome: "temporary workaround",
      summary: expect.stringContaining("green on attempt 2 of 2"),
      worktree,
    });
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
  }, 60_000);

  it("bounds a red named-file re-run at two attempts and routes it to the architect", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const log = path.join(repo.dir, "focused-runs.log");
    const counter = path.join(repo.dir, "focused-runs.count");
    repo.writeFile("test/kernel/widget.test.ts", "// flaky fixture\n");
    writeFocusedRunner(repo, { log, counter, mode: "red" });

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
    const worktree = taskWorktreePath(runtime, "dev-1");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines.map((line) => line.split("|").slice(0, 2).join("|"))).toEqual([
      `${worktree}|test/kernel/widget.test.ts`,
      `${worktree}|test/kernel/widget.test.ts`,
    ]);
    expectPrivateReports(lines, worktree);
    expect(fs.readFileSync(counter, "utf8")).toBe("2");
    expect(architectRan).toBe(true);
    expect(architectSawRed).toBe(true);
    expect(devBlockedRan).toBe(true);
    const records = await runtime.store.listRecords();
    const pipeline = records.find(
      (record) => record.step === DEV_PIPELINE_STEP,
    );
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("architect design needed");
    expect(pipeline?.cicdPipeline?.summary).toContain(
      "test/kernel/widget.test.ts",
    );
    expect(pipeline?.cicdPipeline?.summary).toContain("2 time(s)");
    expect(pipeline?.cicdPipeline?.summary).toContain("still red");
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
  }, 60_000);

  it("re-runs the full tests gate once when the concern names no test file", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const log = path.join(repo.dir, "focused-runs.log");
    const counter = path.join(repo.dir, "focused-runs.count");
    writeFocusedRunner(repo, { log, counter, mode: "green" });

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("dev-1"));
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: "the unit suite flakes under parallel load",
    });
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });

    expect(res.reason).not.toBe("infra");
    const worktree = taskWorktreePath(runtime, "dev-1");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines.map((line) => line.split("|").slice(0, 2).join("|"))).toEqual([
      `${worktree}|`,
    ]);
    expectPrivateReports(lines, worktree);
    const records = await runtime.store.listRecords();
    const pipeline = records.find(
      (record) => record.step === DEV_PIPELINE_STEP,
    );
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline).toEqual({
      concernSeq: expect.any(Number),
      kind: "flaky",
      outcome: "ok",
      summary: expect.stringContaining("green on attempt 1 of 1"),
      worktree,
    });
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-1"]?.status).toBe("merged");
  }, 60_000);
});
describe("dev CI/CD concern advisory derivation", () => {
  it("derives blocking:false only for a pipeline that could not start; a run that asks for design stays blocking", () => {
    const tasks = [task("dev-1")];
    const raise = rec(1, {
      slug: "dev-1",
      step: "implement",
      outcome: outcome({
        summary: "CI red",
        cicdConcern: { kind: "failing", summary: "goal-branch red" },
      }),
    });
    const pipelineRecord = (extra: Record<string, unknown>) =>
      script(2, {
        slug: "dev-1",
        step: DEV_PIPELINE_STEP,
        ok: true,
        cicdPipeline: {
          concernSeq: 1,
          kind: "failing",
          outcome: "architect design needed",
          summary: "dev-pipeline could not run: repo declares no tests gate",
          worktree: "/tmp/wt/dev-1",
          ...extra,
        },
      });

    const advisory = openDevCicdConcern(tasks, [
      raise,
      pipelineRecord({ couldNotStart: true }),
    ]);
    expect(advisory?.needsArchitect).toBe(true);
    expect(advisory?.pipelineSeq).toBe(2);
    expect(advisory?.blocking).toBe(false);

    const blocking = openDevCicdConcern(tasks, [raise, pipelineRecord({})]);
    expect(blocking?.needsArchitect).toBe(true);
    expect(blocking?.pipelineSeq).toBe(2);
    expect(blocking?.blocking).toBeUndefined();
  });
});
