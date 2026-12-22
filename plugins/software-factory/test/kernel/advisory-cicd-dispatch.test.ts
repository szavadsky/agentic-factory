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

describe("advisory CI/CD concerns hold only their raising task while the pipeline runs", () => {
  it("holds the raising task and admits other development before its pipeline runs", () => {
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
    expect(devLaneAllows(task("other"), advisory)).toBe(true);
    expect(devLaneAllows(task("dev"), advisory)).toBe(false);
    expect(
      devLaneAllows(task("dev"), {
        cicdConcern: { ...advisory.cicdConcern, pipelineSeq: 2 },
      }),
    ).toBe(true);
    expect(
      devLaneAllows(task("other"), {
        cicdConcern: { ...advisory.cicdConcern, blocking: undefined },
      }),
    ).toBe(false);
    expect(
      devLaneAllows(task("dev", { kind: "spike", flow: "spike" }), advisory),
    ).toBe(true);
    expect(devLaneAllows(task("dev", { type: "cicd-repair" }), advisory)).toBe(
      true,
    );
  }, 30_000);

  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it.skipIf(process.platform === "win32")(
    "holds the raising task while the dev pipeline runs and lets other dev work proceed",
    async () => {
      const flowRepo = setupFlowRepo({ limits: {} });
      reposToClean.push(flowRepo.repo);
      const { repo, goal } = flowRepo;
      const started = path.join(repo.dir, "pipeline-started");
      const release = path.join(repo.dir, "pipeline-release");
      const finished = path.join(repo.dir, "pipeline-finished");
      const cmd = writePipelineScript(
        repo,
        `touch ${JSON.stringify(started)}
for i in $(seq 1 200); do
  if [ -f ${JSON.stringify(release)} ]; then
    break
  fi
  sleep 0.05
done
touch ${JSON.stringify(finished)}
printf 'outcome: fixed\\nsummary: repaired CI workflow\\n'`,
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
        async (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (slug === "dev-2" && step === "implement") {
            const deadline = Date.now() + 5_000;
            while (!fs.existsSync(started) && Date.now() < deadline) {
              await new Promise<void>((resolve) => setTimeout(resolve, 20));
            }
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
      const raise = records.find(
        (r) => r.slug === "dev-1" && r.step === "implement",
      );
      const dev1Next = records.find(
        (r) =>
          r.slug === "dev-1" &&
          r.seq > raise!.seq &&
          r.step !== DEV_PIPELINE_STEP,
      );
      expect(dev1Next).toBeDefined();
      expect(dev1Next!.seq).toBeGreaterThan(pipeline!.seq);
      expect(Date.parse(dev1Next!.startedAt)).toBeGreaterThanOrEqual(
        Date.parse(pipeline!.endedAt!),
      );
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.cicdConcern).toBeUndefined();
      expect(state.tasks["dev-1"]?.status).toBe("merged");
      expect(state.tasks["dev-2"]?.status).toBe("merged");
    },
    60_000,
  );
});
