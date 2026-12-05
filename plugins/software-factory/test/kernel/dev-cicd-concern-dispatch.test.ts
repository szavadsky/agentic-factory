import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import {
  deferred,
  handleStandardTaskStep,
  seedCommittedTask,
  seedConcernRaise,
  setDevPipeline,
  writeFocusedRunner,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { cause, noBound, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern dispatch ordering", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("dispatches devPipeline ahead of a ready base: continuation in runDispatch", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: fixed\\nsummary: repaired CI workflow\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    await seedCommittedTask(repo, runtime, "prev");
    await runtime.store.appendRecord(
      { iteration: 1, slug: "prev", step: "park", round: 1, actor: "script" },
      { ok: true, cause: cause("empty-diff: parked") },
    );
    await seedConcernRaise(repo, runtime, "dev-raise", {
      kind: "failing",
      summary: "CI workflow broken",
    });

    await writeTask(runtime, task("prev"));
    await writeTask(runtime, task("cont", { base: "prev" }));
    await writeTask(runtime, task("dev-raise"));

    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(res.reason).toBe("boundary");

    const records = await runtime.store.listRecords();
    const pipelineIdx = records.findIndex((r) => r.step === DEV_PIPELINE_STEP);
    const contIdx = records.findIndex((r) => r.slug === "cont");
    expect(pipelineIdx).toBeGreaterThan(-1);
    expect(contIdx).toBeGreaterThan(pipelineIdx);
  }, 60_000);
});

describe("dev CI/CD concern architect and failure dispatch", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("keeps development blocked on architect design needed, triggers architect without a free slot or cancelling in-flight turns, and resumes once architect resolves it", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: architect design needed\\nsummary: CI requires matrix split\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: "workflow flakes on runner",
    });

    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-blocked"));
    await writeTask(runtime, task("spk", { kind: "spike", flow: "spike" }));

    const spikeHoldingSlot = deferred();
    const architectRanWhileSlotHeld = deferred();
    let devBlockedStarted = false;
    let architectSawConcernInPack = false;

    harness.script(
      async (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (step === "architect") {
          const packText =
            (await runtime.store.iterations.read(1, "context-pack.md")) ?? "";
          architectSawConcernInPack = packText.includes(
            "architect design needed",
          );
          expect(devBlockedStarted).toBe(false);
          architectRanWhileSlotHeld.resolve();
          fs.writeFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "# Plan\n\n- Redesigned CI matrix.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              decision: "continue",
              summary: "redesigned CI matrix",
            }),
          );
          return fakeTurnResult(req);
        }
        if (slug === "spk" && step === "implement") {
          await architectRanWhileSlotHeld.promise;
          spikeHoldingSlot.resolve();
          const reportPath = path.join(req.cwd!, spikeReportPath("spk"));
          fs.mkdirSync(path.dirname(reportPath), { recursive: true });
          fs.writeFileSync(reportPath, "# Spike\n\nComplete.\n", "utf8");
          ctx.writeOutcome(outcome({ summary: "spike complete" }));
          return fakeTurnResult(req);
        }
        if (slug === "dev-blocked") {
          devBlockedStarted = true;
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
    await spikeHoldingSlot.promise;

    expect(res.reason).toBe("boundary");
    expect(architectSawConcernInPack).toBe(true);
    expect(devBlockedStarted).toBe(true);

    const records = await runtime.store.listRecords();
    const archIdx = records.findIndex((r) => r.step === "architect");
    const devBlockedIdx = records.findIndex((r) => r.slug === "dev-blocked");
    expect(archIdx).toBeGreaterThan(-1);
    expect(devBlockedIdx).toBeGreaterThan(archIdx);

    const finalState = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(finalState.cicdConcern).toBeUndefined();
    expect(finalState.tasks["dev-blocked"]?.status).toBe("merged");
    expect(finalState.tasks.spk?.status).toBe("finished");
  }, 60_000);

  it("keeps development blocked at wave end when architect sets resolveCicdConcern: false", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: architect design needed\\nsummary: needs schema change\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: "CI schema mismatch",
    });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    let dev2Started = false;
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (step === "architect") {
          fs.writeFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "# Plan\n\n- Waiting for CI redesign.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              decision: "continue",
              resolveCicdConcern: false,
              summary: "deferring CI redesign until next boundary",
            }),
          );
          return fakeTurnResult(req);
        }
        if (slug === "dev-2") dev2Started = true;
        ctx.writeOutcome(outcome({ summary: `${slug} ok` }));
        return fakeTurnResult(req);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(res.reason).toBe("boundary");
    expect(res.cause?.detail).toContain("open CI/CD concern (failing)");
    expect(dev2Started).toBe(false);
  }, 60_000);

  for (const kind of ["failing", "too-slow"] as const) {
    it(`fails loudly as infra when neither devPipeline nor a tests gate exists for a ${kind} concern`, async () => {
      const flowRepo = setupFlowRepo({
        semaphores: [{ name: "overall", max: 1 }],
        limits: { overallSemaphore: "overall" },
      });
      reposToClean.push(flowRepo.repo);
      const { repo, goal } = flowRepo;

      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind,
        summary: "missing runner",
      });
      await writeTask(runtime, task("dev-1"));

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("infra");
      expect(res.cause?.detail).toContain("repo declares no tests gate");
      const records = await runtime.store.listRecords();
      const pipelineRec = records.find((r) => r.step === DEV_PIPELINE_STEP);
      expect(pipelineRec?.ok).toBe(false);
    }, 60_000);
  }
});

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
