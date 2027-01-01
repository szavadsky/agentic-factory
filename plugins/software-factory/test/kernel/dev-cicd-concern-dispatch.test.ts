import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import {
  handleStandardTaskStep,
  seedCommittedTask,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { cause, task } from "./helpers.js";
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

    const res = await runDispatch(runtime, { iteration: 1 });
    expect(res.reason).toBe("boundary");

    const records = await runtime.store.listRecords();
    const pipelineIdx = records.findIndex((r) => r.step === DEV_PIPELINE_STEP);
    const contIdx = records.findIndex((r) => r.slug === "cont");
    expect(pipelineIdx).toBeGreaterThan(-1);
    expect(contIdx).toBeGreaterThan(pipelineIdx);
  });
});

async function runAdvisoryDispatch(opts: {
  repos: ReturnType<typeof setupFlowRepo>["repo"][];
  repoOpts: Parameters<typeof setupFlowRepo>[0];
  kind: "failing" | "too-slow";
  devPipeline?: string[];
}) {
  const flowRepo = setupFlowRepo(opts.repoOpts);
  opts.repos.push(flowRepo.repo);
  const { repo, goal } = flowRepo;
  if (opts.devPipeline) setDevPipeline(repo, opts.devPipeline);

  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });

  await seedConcernRaise(repo, runtime, "dev-1", {
    kind: opts.kind,
    summary: "missing runner",
  });
  await writeTask(runtime, task("dev-1"));
  await writeTask(runtime, task("dev-2"));

  let dev2Started = false;
  harness.script(
    (req, ctx) => {
      const { slug, step } = fakeTurnIdentity(req);
      if (slug === "dev-2" && step === "implement") dev2Started = true;
      return handleStandardTaskStep(req, ctx, slug!, step!);
    },
    { fallback: true },
  );

  const res = await runDispatch(runtime, { iteration: 1 });
  const records = await runtime.store.listRecords();
  const tasks = await runtime.store.listTasks();
  const state = derive(tasks, records, runtime.configs.process.flows);
  const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
  const atPipeline =
    pipeline === undefined
      ? undefined
      : derive(
          tasks,
          records.filter((r) => r.seq <= pipeline.seq),
          runtime.configs.process.flows,
        );
  return {
    res,
    records,
    state,
    atPipeline,
    pipeline,
    dev2Started,
  };
}
function staysLoudAsInfra(
  reposToClean: ReturnType<typeof setupFlowRepo>["repo"][],
): void {
  it("stays loud as infra when a configured devPipeline runs and fails", async () => {
    const flowRepo = setupFlowRepo({ limits: {} });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    setDevPipeline(repo, ["exit 1"]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: "CI red",
    });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    let dev2Started = false;
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (slug === "dev-2") dev2Started = true;
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { iteration: 1 });

    expect(res.reason).toBe("infra");
    expect(res.cause?.detail).toContain("devPipeline failed");
    expect(dev2Started).toBe(false);
    const records = await runtime.store.listRecords();
    const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
    expect(pipeline?.ok).toBe(false);
    expect(pipeline?.cicdPipeline).toBeUndefined();
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern?.repairSlug).toBeUndefined();
    expect(state.cicdConcern?.pipelineSeq).toBeUndefined();
    expect(state.cicdConcern?.blocking).toBeUndefined();
  });
}

describe("dev CI/CD concern architect and failure dispatch", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("a flaky cannot-close concern opens an emergency repair and continues development", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: cannot close\\nsummary: workflow flakes on runner\\n'`,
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

    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (slug === "spk" && step === "implement") {
          const reportPath = path.join(req.cwd!, spikeReportPath("spk"));
          fs.mkdirSync(path.dirname(reportPath), { recursive: true });
          fs.writeFileSync(reportPath, "# Spike\n\nComplete.\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "spike complete",
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { iteration: 1 });

    expect(res.reason).toBe("boundary");

    const records = await runtime.store.listRecords();
    const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.summary).toContain(
      "; repair task cicd-repair-1",
    );

    const tasks = await runtime.store.listTasks();
    const repairs = tasks.filter((t) => t.type === CICD_REPAIR_TYPE);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.slug).toBe("cicd-repair-1");
    expect(repairs[0]!.source).toBe(
      `cicd-concern ${pipeline?.cicdPipeline?.concernSeq}`,
    );
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const pipelineIdx = records.findIndex((r) => r.step === DEV_PIPELINE_STEP);
    const repairIdx = records.findIndex((r) => r.slug === "cicd-repair-1");
    const devBlockedIdx = records.findIndex((r) => r.slug === "dev-blocked");
    expect(pipelineIdx).toBeGreaterThan(-1);
    expect(repairIdx).toBeGreaterThan(pipelineIdx);
    expect(devBlockedIdx).toBeGreaterThan(-1);

    const finalState = derive(tasks, records, runtime.configs.process.flows);
    expect(finalState.cicdConcern).toBeUndefined();
    expect(finalState.tasks["dev-blocked"]?.status).toBe("merged");
    expect(finalState.tasks["cicd-repair-1"]?.status).toBe("merged");
    expect(finalState.tasks.spk?.status).toBe("finished");
  });

  it("a failing cannot-close concern blocks development while its emergency repair runs, then resumes after it lands", async () => {
    const flowRepo = setupFlowRepo({
      limits: {},
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;

    const cmd = writePipelineScript(
      repo,
      `printf 'outcome: cannot close\\nsummary: workflow fails on runner\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "failing",
      summary: "CI workflow broken",
    });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    let concernBlockingDuringRepair: boolean | undefined;
    let dev2StartedDuringRepair: boolean | undefined;
    harness.script(
      async (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (slug === "cicd-repair-1" && step === "implement") {
          const recordsDuring = await runtime.store.listRecords();
          const stateDuring = derive(
            await runtime.store.listTasks(),
            recordsDuring,
            runtime.configs.process.flows,
          );
          concernBlockingDuringRepair =
            stateDuring.cicdConcern?.kind === "failing" &&
            stateDuring.cicdConcern?.blocking !== false &&
            stateDuring.cicdConcern?.repairSlug === slug;
          dev2StartedDuringRepair = recordsDuring.some(
            (r) => r.slug === "dev-2",
          );
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { iteration: 1 });
    expect(res.reason).toBe("boundary");
    expect(concernBlockingDuringRepair).toBe(true);
    expect(dev2StartedDuringRepair).toBe(false);

    const records = await runtime.store.listRecords();
    const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.summary).toContain(
      "; repair task cicd-repair-1",
    );
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const repairIdx = records.findIndex((r) => r.slug === "cicd-repair-1");
    const dev2Idx = records.findIndex((r) => r.slug === "dev-2");
    expect(repairIdx).toBeGreaterThan(-1);
    expect(dev2Idx).toBeGreaterThan(repairIdx);

    const finalState = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(finalState.cicdConcern).toBeUndefined();
    expect(finalState.tasks["dev-2"]?.status).toBe("merged");
    expect(finalState.tasks["cicd-repair-1"]?.status).toBe("merged");
  });

  for (const kind of ["failing", "too-slow"] as const) {
    it.skipIf(process.platform === "win32" && kind === "failing")(
      `defers a ${kind} concern as advisory when neither devPipeline nor a tests gate exists: launch not infra-stopped, development dispatched`,
      async () => {
        const { res, state, pipeline, dev2Started } = await runAdvisoryDispatch(
          {
            repos: reposToClean,
            repoOpts: { limits: {} },
            kind,
          },
        );

        expect(res.reason).toBe("boundary");
        expect(dev2Started).toBe(true);
        expect(pipeline?.ok).toBe(true);
        expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
        expect(pipeline?.cicdPipeline?.couldNotStart).toBe(true);
        expect(pipeline?.cicdPipeline?.summary).toContain(
          "dev-pipeline could not run",
        );
        expect(pipeline?.cicdPipeline?.summary).toContain(
          "repo declares no tests gate",
        );
        expect(state.cicdConcern?.blocking).toBe(false);
        expect(state.cicdConcern?.repairSlug).toBeUndefined();
        expect(state.cicdConcern?.pipelineSeq).toBe(pipeline?.seq);
        expect(state.tasks["dev-2"]?.status).toBe("merged");
      },
    );
  }

  it("defers a failing concern as advisory when the tests gate is slow-tier only", async () => {
    const { res, state, pipeline, dev2Started } = await runAdvisoryDispatch({
      repos: reposToClean,
      repoOpts: {
        limits: {},
        gates: [
          {
            id: "tests",
            command: "true",
            tier: "slow",
            describe: "hardware-gated suite",
          },
        ],
      },
      kind: "failing",
    });

    expect(res.reason).toBe("boundary");
    expect(dev2Started).toBe(true);
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.couldNotStart).toBe(true);
    expect(pipeline?.cicdPipeline?.summary).toContain("slow-tier");
    expect(state.cicdConcern?.blocking).toBe(false);
    expect(state.cicdConcern?.repairSlug).toBeUndefined();
    expect(state.cicdConcern?.pipelineSeq).toBe(pipeline?.seq);
    expect(state.tasks["dev-2"]?.status).toBe("merged");
  });

  it("defers a failing concern as advisory when the configured devPipeline command cannot start", async () => {
    const { res, state, pipeline, dev2Started } = await runAdvisoryDispatch({
      repos: reposToClean,
      repoOpts: { limits: {} },
      kind: "failing",
      devPipeline: ["factory-missing-pipeline-command --verify"],
    });

    expect(res.reason).toBe("boundary");
    expect(dev2Started).toBe(true);
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.couldNotStart).toBe(true);
    expect(pipeline?.cicdPipeline?.summary).toContain("could not start");
    expect(state.cicdConcern?.blocking).toBe(false);
    expect(state.cicdConcern?.repairSlug).toBeUndefined();
    expect(state.cicdConcern?.pipelineSeq).toBe(pipeline?.seq);
    expect(state.tasks["dev-2"]?.status).toBe("merged");
  });

  it("defers a failing concern as advisory when the configured devPipeline outlives the tests gate bound", async () => {
    const { res, state, atPipeline, pipeline, dev2Started } =
      await runAdvisoryDispatch({
        repos: reposToClean,
        repoOpts: {
          limits: {},
          gates: [{ id: "tests", command: "true", timeoutSec: 1 }],
        },
        kind: "failing",
        devPipeline: ["sleep 5"],
      });

    expect(res.reason).toBe("boundary");
    expect(dev2Started).toBe(true);
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.couldNotStart).toBe(true);
    expect(pipeline?.cicdPipeline?.summary).toContain("timed out after 1s");
    expect(atPipeline?.cicdConcern?.blocking).toBe(false);
    expect(atPipeline?.cicdConcern?.repairSlug).toBeUndefined();
    expect(atPipeline?.cicdConcern?.pipelineSeq).toBe(pipeline?.seq);
    // dev-1's settled tests green after the verdict ends the advisory
    // incident's evidence lifetime; already-dispatched dev-2 still merges.
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-2"]?.status).toBe("merged");
  });

  it("defers a failing concern as advisory when the configured devPipeline exits 124 with a deadline detail", async () => {
    const { res, state, atPipeline, pipeline, dev2Started } =
      await runAdvisoryDispatch({
        repos: reposToClean,
        repoOpts: {
          limits: {},
          gates: [{ id: "tests", command: "true", timeoutSec: 1 }],
        },
        kind: "failing",
        devPipeline: [
          "echo 'tests gate: retry deadline 1s exceeded' >&2; exit 124",
        ],
      });

    expect(res.reason).toBe("boundary");
    expect(dev2Started).toBe(true);
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    expect(pipeline?.cicdPipeline?.couldNotStart).toBe(true);
    expect(pipeline?.cicdPipeline?.summary).toContain(
      "devPipeline command timed out after 1s",
    );
    expect(pipeline?.cicdPipeline?.summary).toContain(
      "tests gate: retry deadline 1s exceeded",
    );
    expect(pipeline?.cicdPipeline?.summary).not.toContain("devPipeline failed");
    expect(atPipeline?.cicdConcern?.blocking).toBe(false);
    expect(atPipeline?.cicdConcern?.repairSlug).toBeUndefined();
    expect(atPipeline?.cicdConcern?.pipelineSeq).toBe(pipeline?.seq);
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-2"]?.status).toBe("merged");
  });

  staysLoudAsInfra(reposToClean);
});
