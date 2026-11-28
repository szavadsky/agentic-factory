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
import { cause, task } from "./helpers.js";
import {
  deferred,
  handleStandardTaskStep,
  seedCommittedTask,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

describe("dev CI/CD concern dispatch ordering", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("dispatches devPipeline ahead of a ready base: continuation in runDispatch", async () => {
    const flowRepo = setupFlowRepo({
      limits: { concurrency: { overall: 1 } },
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

    const res = await runDispatch(runtime, { iteration: 1 });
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
      limits: { concurrency: { overall: 1 } },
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

    const res = await runDispatch(runtime, { iteration: 1 });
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
      limits: { concurrency: { overall: 1 } },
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

    const res = await runDispatch(runtime, { iteration: 1 });
    expect(res.reason).toBe("boundary");
    expect(res.cause?.detail).toContain("open CI/CD concern (failing)");
    expect(dev2Started).toBe(false);
  }, 60_000);

  it("fails loudly as infra when devPipeline is missing or exits non-zero", async () => {
    const flowRepo = setupFlowRepo({
      limits: { concurrency: { overall: 1 } },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: "missing runner",
    });
    await writeTask(runtime, task("dev-1"));

    const res = await runDispatch(runtime, { iteration: 1 });
    expect(res.reason).toBe("infra");
    expect(res.cause?.detail).toContain("repo.devPipeline is not configured");
    const records = await runtime.store.listRecords();
    const pipelineRec = records.find((r) => r.step === DEV_PIPELINE_STEP);
    expect(pipelineRec?.ok).toBe(false);
  }, 60_000);
});
