import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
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
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

type SeedStep =
  "implement" | "checks" | "qa" | "review-approve" | "review-changes";

async function seedTurns(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  steps: readonly SeedStep[],
): Promise<void> {
  const { commit, tree } = await seedCommittedTask(repo, runtime, slug);
  const meta = { iteration: 1, slug, round: 1 };
  for (const step of steps) {
    if (step === "implement") {
      await runtime.store.appendRecord(
        {
          ...meta,
          step: "implement",
          actor: "agent",
          alias: "implementer",
          model: { id: "fake" },
        },
        {
          stop: { kind: "done" },
          commit,
          tree,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: `${slug} implemented`,
          }),
        },
      );
    } else if (step === "checks") {
      await runtime.store.appendRecord(
        { ...meta, step: "checks", actor: "script" },
        { ok: true, tree },
      );
    } else if (step === "qa") {
      await runtime.store.appendRecord(
        {
          ...meta,
          step: "qa",
          actor: "agent",
          alias: "qa",
          model: { id: "fake" },
        },
        {
          stop: { kind: "done" },
          commit,
          tree,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: `${slug} qa`,
            qa: { verdict: "accept" },
          }),
        },
      );
    } else {
      await runtime.store.appendRecord(
        {
          ...meta,
          step: "review",
          actor: "agent",
          alias: "reviewer",
          model: { id: "fake" },
        },
        {
          stop: { kind: "done" },
          commit,
          tree,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary:
              step === "review-approve"
                ? `${slug} approved`
                : `${slug} changes`,
            verdict: step === "review-approve" ? "approve" : "changes",
          }),
        },
      );
    }
  }
  await writeTask(runtime, task(slug));
}

describe("gating CI/CD concern holds new author turns, not tasks", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("merges approved green work and continues QA and review while holding implementer turns and running repair and spikes", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const started = path.join(repo.dir, "pipeline-started");
    const release = path.join(repo.dir, "pipeline-release");
    const cmd = writePipelineScript(
      repo,
      `touch ${JSON.stringify(started)}
for i in $(seq 1 2400); do
  if [ -f ${JSON.stringify(release)} ]; then
    break
  fi
  sleep 0.05
done
printf 'outcome: cannot close\\nsummary: still red\\n'`,
    );
    setDevPipeline(repo, [cmd]);

    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("raiser"));
    await seedConcernRaise(repo, runtime, "raiser", {
      kind: "failing",
      summary: "goal branch red",
    });
    await seedTurns(repo, runtime, "qa-turn", ["implement", "checks"]);
    await seedTurns(repo, runtime, "review-turn", [
      "implement",
      "checks",
      "qa",
      "checks",
    ]);
    await seedTurns(repo, runtime, "approved", [
      "implement",
      "checks",
      "qa",
      "checks",
      "review-approve",
    ]);
    await seedTurns(repo, runtime, "reopened", [
      "implement",
      "checks",
      "qa",
      "checks",
      "review-changes",
    ]);
    await writeTask(runtime, task("fresh"));
    await writeTask(runtime, task("spk", { kind: "spike", flow: "spike" }));

    const seeded = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(seeded.tasks["qa-turn"]?.phase).toBe("qa");
    expect(seeded.tasks["review-turn"]?.phase).toBe("review");
    expect(seeded.tasks["approved"]?.phase).toBe("merge");
    expect(seeded.tasks["reopened"]?.phase).toBe("implement");
    expect(seeded.tasks["reopened"]?.started).toBe(true);

    let repairSawOpenConcern: boolean | undefined;
    let authorSawOpenConcern: boolean | undefined;
    harness.script(
      async (req, ctx) => {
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
        if (slug?.startsWith("cicd-repair") && step === "implement") {
          const state = derive(
            await runtime.store.listTasks(),
            await runtime.store.listRecords(),
            runtime.configs.process.flows,
          );
          repairSawOpenConcern =
            state.cicdConcern !== undefined &&
            state.cicdConcern.blocking !== false;
        }
        if ((slug === "fresh" || slug === "reopened") && step === "implement") {
          const state = derive(
            await runtime.store.listTasks(),
            await runtime.store.listRecords(),
            runtime.configs.process.flows,
          );
          authorSawOpenConcern =
            state.cicdConcern !== undefined &&
            state.cicdConcern.blocking !== false;
        }
        if (slug === "reopened" && step === "implement") {
          fs.writeFileSync(
            path.join(req.cwd!, "reopened.txt"),
            "reopened v2\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "reopened implemented",
              changeSummary: "update reopened.txt",
            }),
          );
          return fakeTurnResult(req);
        }
        return handleStandardTaskStep(req, ctx, slug!, step!);
      },
      { fallback: true },
    );

    const dispatchPromise = runDispatch(runtime, { iteration: 1 });
    let openState: ReturnType<typeof derive> | undefined;
    const deadline = Date.now() + 120_000;
    try {
      while (Date.now() < deadline) {
        const records = await runtime.store.listRecords();
        const approvedMerged = records.some(
          (record) =>
            record.slug === "approved" &&
            record.step === "merge" &&
            record.ok === true &&
            record.endedAt !== undefined,
        );
        const qaRan = records.some(
          (record) =>
            record.slug === "qa-turn" &&
            record.step === "qa" &&
            record.endedAt !== undefined,
        );
        const reviewRan = records.some(
          (record) =>
            record.slug === "review-turn" &&
            record.step === "review" &&
            record.endedAt !== undefined,
        );
        const spikeRan = records.some(
          (record) =>
            record.slug === "spk" &&
            record.step === "implement" &&
            record.endedAt !== undefined,
        );
        if (approvedMerged && qaRan && reviewRan && spikeRan) {
          openState = derive(
            await runtime.store.listTasks(),
            records,
            runtime.configs.process.flows,
          );
          expect(records.filter((record) => record.slug === "fresh")).toEqual(
            [],
          );
          expect(
            records.filter(
              (record) =>
                record.slug === "reopened" && record.step === "implement",
            ),
          ).toHaveLength(1);
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      fs.writeFileSync(release, "release\n", "utf8");
    }
    const res = await dispatchPromise;

    expect(openState).toBeDefined();
    expect(openState!.cicdConcern).toBeDefined();
    expect(openState!.cicdConcern?.blocking).not.toBe(false);
    expect(res.reason).toBe("boundary");
    expect(repairSawOpenConcern).toBe(true);
    expect(authorSawOpenConcern).toBe(false);

    const records = await runtime.store.listRecords();
    const pipeline = records.find(
      (record) => record.step === DEV_PIPELINE_STEP,
    );
    expect(pipeline?.cicdPipeline?.outcome).toBe("cannot close");
    const tasks = await runtime.store.listTasks();
    const repairs = tasks.filter((item) => item.type === CICD_REPAIR_TYPE);
    expect(repairs).toHaveLength(1);
    const state = derive(tasks, records, runtime.configs.process.flows);
    expect(state.cicdConcern).toBeUndefined();
    for (const slug of [
      "raiser",
      "qa-turn",
      "review-turn",
      "approved",
      "reopened",
      "fresh",
      repairs[0]!.slug,
    ]) {
      expect(state.tasks[slug]?.status).toBe("merged");
    }
    expect(state.tasks.spk?.status).toBe("finished");
  });
});
