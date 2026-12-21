import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { devLaneAllows } from "../../src/kernel/dev-gating.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { noBound, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

describe("advisory CI/CD concerns never hold development dispatch", () => {
  it("admits development for a flaky concern before its pipeline runs", () => {
    const advisory = {
      cicdConcern: {
        concernSeq: 1,
        slug: "dev",
        step: "implement",
        kind: "flaky" as const,
        summary: "flakes under load",
        blocking: false,
      },
    };
    expect(devLaneAllows(task("dev"), advisory)).toBe(true);
    expect(
      devLaneAllows(task("dev"), {
        cicdConcern: { ...advisory.cicdConcern, pipelineSeq: 2 },
      }),
    ).toBe(true);
    expect(
      devLaneAllows(task("dev"), {
        cicdConcern: { ...advisory.cicdConcern, blocking: undefined },
      }),
    ).toBe(false);
    expect(
      devLaneAllows(task("repair", { type: "cicd-repair" }), advisory),
    ).toBe(true);
  }, 30_000);

  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("starts a ready dev task while a flaky concern's dev pipeline is still running", async () => {
    const flowRepo = setupFlowRepo({ limits: {} });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const release = path.join(repo.dir, "pipeline-release");
    const finished = path.join(repo.dir, "pipeline-finished");
    const cmd = writePipelineScript(
      repo,
      `for i in $(seq 1 100); do [ -f ${JSON.stringify(release)} ] && break; sleep 0.05; done; touch ${JSON.stringify(finished)}; printf 'outcome: fixed\\nsummary: repaired CI workflow\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: "flakes under load",
    });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    let dev2StartedBeforePipelineEnded = false;
    harness.script(
      (req, ctx) => {
        const { slug, step } = fakeTurnIdentity(req);
        if (slug === "dev-2" && step === "implement") {
          dev2StartedBeforePipelineEnded = !fs.existsSync(finished);
          fs.writeFileSync(release, "release\n", "utf8");
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(res.reason).toBe("boundary");
    expect(dev2StartedBeforePipelineEnded).toBe(true);
    const records = await runtime.store.listRecords();
    const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("fixed");
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-2"]?.status).toBe("merged");
  }, 60_000);
});
