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
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { task } from "./helpers.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
} from "./dev-cicd-dispatch-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

describe("dev CI/CD concern flaky declared tests gate", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) {
      cleanupFlowRepo(reposToClean.pop()!);
    }
  });

  it("routes a still-red flaky concern to the architect instead of an infra stop", async () => {
    const flowRepo = setupFlowRepo({
      limits: { concurrency: { overall: 2 } },
      gates: [{ id: "tests", command: "bash .factory/tests-gate.sh" }],
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const gateLog = path.join(repo.dir, "tests-gate.log");
    const gateCount = path.join(repo.dir, "tests-gate.count");
    repo.writeFile(
      ".factory/tests-gate.sh",
      [
        "#!/usr/bin/env bash",
        "set -u",
        `n=$(cat ${JSON.stringify(gateCount)} 2>/dev/null || echo 0)`,
        `echo "$PWD" >> ${JSON.stringify(gateLog)}`,
        `echo $((n + 1)) > ${JSON.stringify(gateCount)}`,
        'if [ "$n" -eq 0 ]; then',
        '  echo "widget.test.ts: timed out" >&2',
        "  exit 1",
        "fi",
        "exit 0",
      ].join("\n"),
    );
    repo.commit("add tests gate");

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

    const res = await runDispatch(runtime, { iteration: 1 });

    expect(res.reason).not.toBe("infra");
    expect(architectRan).toBe(true);
    expect(architectSawRed).toBe(true);
    expect(devBlockedRan).toBe(true);
    const worktree = taskWorktreePath(runtime, "dev-1");
    expect(fs.readFileSync(gateLog, "utf8").trim().split("\n")[0]).toBe(
      worktree,
    );
    const records = await runtime.store.listRecords();
    const pipeline = records.find(
      (record) => record.step === DEV_PIPELINE_STEP,
    );
    expect(pipeline?.ok).toBe(true);
    expect(pipeline?.cicdPipeline?.outcome).toBe("architect design needed");
    expect(pipeline?.cicdPipeline?.summary).toContain("still red");
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.cicdConcern).toBeUndefined();
    expect(state.tasks["dev-blocked"]?.status).toBe("merged");
  }, 60_000);
});
