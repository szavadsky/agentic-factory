import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { devLaneAllows } from "../../src/kernel/dev-gating.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { makeFlow } from "./dev-cicd-concern-helpers.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { task } from "./helpers.js";
import { makeRuntime, setupFlowRepo, writeTask } from "./s2-helpers.js";

describe("advisory CI/CD concerns hold nobody, their reporter included", () => {
  it("admits every development turn while a flaky or too-slow concern is open", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const author = (slug: string) =>
      ({ kind: "step", slug, step: "implement", round: 1 }) as const;
    const review = (slug: string) =>
      ({ kind: "step", slug, step: "review", round: 1 }) as const;

    for (const kind of ["flaky", "too-slow"] as const) {
      const advisory = {
        cicdConcern: {
          concernSeq: 1,
          slug: "dev",
          step: "implement",
          kind,
          summary: `${kind} under load`,
          blocking: false,
        },
      };
      expect(
        devLaneAllows(task("other"), author("other"), advisory, flows),
      ).toBe(true);
      expect(devLaneAllows(task("dev"), author("dev"), advisory, flows)).toBe(
        true,
      );
      expect(
        devLaneAllows(
          task("dev"),
          review("dev"),
          { cicdConcern: { ...advisory.cicdConcern, pipelineSeq: 2 } },
          flows,
        ),
      ).toBe(true);
      expect(
        devLaneAllows(
          task("dev", { kind: "spike", flow: "spike" }),
          author("dev"),
          advisory,
          flows,
        ),
      ).toBe(true);
      expect(
        devLaneAllows(
          task("dev", { type: "cicd-repair" }),
          author("dev"),
          advisory,
          flows,
        ),
      ).toBe(true);
    }

    const gating = {
      cicdConcern: {
        concernSeq: 1,
        slug: "dev",
        step: "implement",
        kind: "failing" as const,
        summary: "goal gates red",
      },
    };
    expect(devLaneAllows(task("other"), author("other"), gating, flows)).toBe(
      false,
    );
    expect(
      devLaneAllows(
        task("fix", { fixes: ["risk-gate"] }),
        author("fix"),
        gating,
        flows,
        new Set(["risk-gate"]),
      ),
    ).toBe(false);
    expect(devLaneAllows(task("other"), review("other"), gating, flows)).toBe(
      true,
    );
    expect(
      devLaneAllows(
        task("other"),
        { kind: "checks", slug: "other" },
        gating,
        flows,
      ),
    ).toBe(true);
    expect(
      devLaneAllows(
        task("other"),
        { kind: "merge", slug: "other" },
        gating,
        flows,
      ),
    ).toBe(true);
    expect(
      devLaneAllows(
        task("repair", { type: "cicd-repair" }),
        author("repair"),
        gating,
        flows,
      ),
    ).toBe(true);
    expect(
      devLaneAllows(
        task("spk", { kind: "spike", flow: "spike" }),
        author("spk"),
        gating,
        flows,
      ),
    ).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "lets the reporter and other development proceed while the dev pipeline runs",
    async () => {
      const flowRepo = setupFlowRepo({
        semaphores: [{ name: "overall", max: 2 }],
        limits: { overallSemaphore: "overall" },
      });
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

      const seen = { reporter: false, other: false };
      let reporterRanBeforePipelineEnded = false;
      let otherStartedBeforePipelineEnded = false;
      const maybeRelease = (): void => {
        if (seen.reporter && seen.other)
          fs.writeFileSync(release, "release\n", "utf8");
      };
      const waitForPipelineStart = async (): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
      };

      harness.script(
        async (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (slug === "dev-1" && step !== "implement") {
            await waitForPipelineStart();
            seen.reporter = true;
            reporterRanBeforePipelineEnded =
              fs.existsSync(started) && !fs.existsSync(finished);
            maybeRelease();
          }
          if (slug === "dev-2" && step === "implement") {
            await waitForPipelineStart();
            seen.other = true;
            otherStartedBeforePipelineEnded =
              fs.existsSync(started) && !fs.existsSync(finished);
            maybeRelease();
          }
          return handleStandardTaskStep(req, ctx, slug!, step!);
        },
        { fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res.reason).toBe("boundary");
      expect(reporterRanBeforePipelineEnded).toBe(true);
      expect(otherStartedBeforePipelineEnded).toBe(true);
      const records = await runtime.store.listRecords();
      const pipeline = records.find((r) => r.step === DEV_PIPELINE_STEP);
      expect(pipeline?.ok).toBe(true);
      expect(pipeline?.cicdPipeline?.outcome).toBe("fixed");
      const raise = records.find(
        (r) => r.slug === "dev-1" && r.step === "implement",
      );
      const reporterNext = records.find(
        (r) =>
          r.slug === "dev-1" &&
          r.seq > raise!.seq &&
          r.step !== DEV_PIPELINE_STEP,
      );
      expect(reporterNext).toBeDefined();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.cicdConcern).toBeUndefined();
      expect(state.tasks["dev-1"]?.status).toBe("merged");
      expect(state.tasks["dev-2"]?.status).toBe("merged");
    },
  );
});
