import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import type { DevPipelineOutcome } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  deferred,
  handleStandardTaskStep,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern pipeline and spike dispatch", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  for (const closingOutcome of [
    "ok",
    "fixed",
    "temporary workaround",
  ] as const satisfies readonly DevPipelineOutcome[]) {
    it.skipIf(process.platform === "win32")(
      `dispatches devPipeline in the raising worktree, starts the spike and waiting dev turns while the pipeline is open, keeps the in-flight turn, and resolves on "${closingOutcome}"`,
      async () => {
        const flowRepo = setupFlowRepo({
          semaphores: [{ name: "overall", max: 2 }],
          limits: { overallSemaphore: "overall" },
        });
        reposToClean.push(flowRepo.repo);
        const { repo, goal } = flowRepo;

        const logFile = path.join(repo.dir, "pipeline-run.log");
        const pipelineStarted = path.join(
          repo.dir,
          "pipeline-started.sentinel",
        );
        const spikeStarted = path.join(repo.dir, "spike-started.sentinel");
        const cmd = writePipelineScript(
          repo,
          `pwd > ${JSON.stringify(logFile)}
echo "$FACTORY_CICD_CONCERN_KIND|$FACTORY_CICD_CONCERN_SLUG" >> ${JSON.stringify(logFile)}
touch ${JSON.stringify(pipelineStarted)}
for attempt in $(seq 1 150); do
  if [ -e ${JSON.stringify(spikeStarted)} ]; then
    break
  fi
  sleep 0.1
done
if [ ! -e ${JSON.stringify(spikeStarted)} ]; then
  echo "spike did not start while the concern was open" >&2
  exit 1
fi
printf 'outcome: %s\\nsummary: resolved as %s\\n' ${JSON.stringify(closingOutcome)} ${JSON.stringify(closingOutcome)}`,
        );
        setDevPipeline(repo, [cmd]);

        const harness = new FakeHarness({ id: "fake" });
        const runtime = await makeRuntime(repo, goal, { fake: harness });

        await writeTask(runtime, task("dev-inflight"));
        await writeTask(runtime, task("dev-raise"));
        await writeTask(runtime, task("dev-waiting"));
        await writeTask(runtime, task("spk", { kind: "spike", flow: "spike" }));

        const inflightStarted = deferred();
        const releaseInflight = deferred();
        let spikeSawOpenConcern = false;
        let spikeSawOpenPipeline = false;
        let waitingSawOpenConcern = false;
        let waitingSawOpenPipeline = false;

        harness.script(
          async (req, ctx) => {
            const { slug, step } = fakeTurnIdentity(req);
            if (slug === "dev-inflight" && step === "implement") {
              inflightStarted.resolve();
              await releaseInflight.promise;
            }
            if (slug === "dev-raise" && step === "implement") {
              await inflightStarted.promise;
            }
            if (slug === "dev-waiting" && step === "implement") {
              const records = await runtime.store.listRecords();
              const state = derive(
                await runtime.store.listTasks(),
                records,
                runtime.configs.process.flows,
              );
              waitingSawOpenConcern =
                state.cicdConcern !== undefined &&
                state.cicdConcern.pipelineSeq === undefined;
              waitingSawOpenPipeline = records.some(
                (record) =>
                  record.step === DEV_PIPELINE_STEP &&
                  record.endedAt === undefined,
              );
            }
            if (slug === "spk" && step === "implement") {
              expect(promptWithFolder(req)).not.toContain("cicdConcern");
              const spikeDeadline = Date.now() + 5_000;
              while (
                !fs.existsSync(pipelineStarted) &&
                Date.now() < spikeDeadline
              ) {
                await new Promise<void>((resolve) => setTimeout(resolve, 20));
              }
              const records = await runtime.store.listRecords();
              const spikeState = derive(
                await runtime.store.listTasks(),
                records,
                runtime.configs.process.flows,
              );
              spikeSawOpenConcern =
                spikeState.cicdConcern !== undefined &&
                spikeState.cicdConcern.pipelineSeq === undefined;
              spikeSawOpenPipeline = records.some(
                (record) =>
                  record.step === DEV_PIPELINE_STEP &&
                  record.endedAt === undefined,
              );
              fs.writeFileSync(spikeStarted, "", "utf8");
              const reportPath = path.join(req.cwd!, spikeReportPath("spk"));
              fs.mkdirSync(path.dirname(reportPath), { recursive: true });
              fs.writeFileSync(reportPath, "# Finding\n\nSpike ok.\n", "utf8");
              ctx.writeOutcome(
                outcome({
                  summary: "spk implemented",
                  ending: { ending: "integrate" },
                }),
              );
              return fakeTurnResult(req);
            }
            if (slug === "dev-raise" && step === "implement") {
              expect(promptWithFolder(req)).toContain("cicdConcern:");
              fs.writeFileSync(
                path.join(req.cwd!, `${slug}.txt`),
                `${slug}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  summary: `${slug} implemented`,
                  changeSummary: `add ${slug}.txt`,
                  ending: { ending: "integrate" },
                  cicdConcern: {
                    kind: "too slow",
                    summary: "CI gate exceeds timeout",
                  },
                }),
              );
              return fakeTurnResult(req);
            }
            return handleStandardTaskStep(req, ctx, slug!, step!);
          },
          { fallback: true },
        );

        const dispatchPromise = runDispatch(runtime, {
          ...noBound,
          iteration: 1,
        });
        const poll = setInterval(() => {
          if (fs.existsSync(logFile)) {
            clearInterval(poll);
            releaseInflight.resolve();
          }
        }, 20);

        const res = await dispatchPromise;
        clearInterval(poll);
        expect(res.reason).toBe("boundary");

        const [loggedPwd, loggedEnv] = fs
          .readFileSync(logFile, "utf8")
          .trim()
          .split("\n");
        expect(canonicalPath(loggedPwd!)).toBe(
          canonicalPath(taskWorktreePath(runtime, "dev-raise")),
        );
        expect(loggedEnv).toBe("too-slow|dev-raise");
        expect(
          spikeSawOpenConcern,
          "spike should start while the CI/CD concern is open",
        ).toBe(true);
        expect(
          spikeSawOpenPipeline,
          "spike should see a dev-pipeline record still in flight",
        ).toBe(true);
        expect(
          waitingSawOpenConcern,
          "a waiting dev turn should not be blocked by an advisory concern",
        ).toBe(true);
        expect(
          waitingSawOpenPipeline,
          "a waiting dev turn should start while the dev pipeline is open",
        ).toBe(true);

        const records = await runtime.store.listRecords();
        const pipelineIdx = records.findIndex(
          (r) => r.step === DEV_PIPELINE_STEP,
        );
        const spikeIdx = records.findIndex(
          (r) => r.slug === "spk" && r.step === "implement",
        );
        const waitingIdx = records.findIndex((r) => r.slug === "dev-waiting");
        expect(pipelineIdx).toBeGreaterThan(-1);
        expect(spikeIdx).toBeGreaterThan(pipelineIdx);
        expect(waitingIdx).toBeGreaterThan(pipelineIdx);

        const pipelineRec = records[pipelineIdx]!;
        expect(pipelineRec.ok).toBe(true);
        expect(pipelineRec.cicdPipeline?.outcome).toBe(closingOutcome);
        expect(pipelineRec.cicdPipeline?.kind).toBe("too-slow");

        const finalState = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(finalState.cicdConcern).toBeUndefined();
        expect(finalState.tasks["dev-inflight"]?.status).toBe("merged");
        expect(finalState.tasks["dev-waiting"]?.status).toBe("merged");
        expect(finalState.tasks.spk?.status).toBe("finished");
      },
    );
  }
});
