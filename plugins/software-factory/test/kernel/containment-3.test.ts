import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { git } from "../../src/core/git/exec.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { infraPath } from "../../src/kernel/infra.js";
import { adjudicateInfraChecks } from "../../src/kernel/infra-verdict.js";
import { landStoreCommits } from "../../src/kernel/store-backend.js";
import type { Action, KernelRuntime } from "../../src/kernel/types.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
} from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptDecider,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function scriptReviewApprove(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "approved",
          verdict: "approve",
          changeSummary: "add task.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "task", step: "review" }) },
  );
}

async function expectMergedCleanly(runtime: KernelRuntime): Promise<void> {
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("merged");
  expect(
    records.filter((r) => r.slug === "task" && r.step === "park"),
  ).toHaveLength(0);
  expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
}

async function refusesMergeWhoseIntegrationHeadPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "implemented", changeSummary: "add task.txt" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "approved",
        verdict: "approve",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const file = task("task", { scope: ["task.txt"] });
  await writeTask(runtime, file);
  const drive = async (action: Action): Promise<void> => {
    const before = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await executeTaskAction(runtime, file, action, 1, before.tasks[file.slug]!);
  };
  await drive({ kind: "step", slug: "task", step: "implement", round: 1 });
  await drive({ kind: "step", slug: "task", step: "review", round: 1 });
  // Differ the merged tree so the merge gates run: without a concurrent
  // landing the merge would skip them on the already-judged tree.
  fs.writeFileSync(path.join(checkout, "other.txt"), "other\n", "utf8");
  repo.git(["add", "other.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent landing"], { cwd: checkout });
  await drive({ kind: "merge", slug: "task" });
  scriptStallLeave(harness, ["task"]);
  scriptDecider(harness, { summary: "landing refused", verdict: "reject" });
  await runDispatch(runtime, { ...noBound, iteration: 1 });

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("parked");

  return { records, state };
}

async function refusesMergeWhoseIntegrationHeadPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof refusesMergeWhoseIntegrationHeadPart1>>,
) {
  const { state, records } = scope;
  expect(state.tasks.task!.cause?.kind).toBe("merge-failed");
  expect(causeText(state.tasks.task!.cause)).toContain(
    "merge-failed: integration-moved: expected ",
  );
  const failed = records.filter(
    (r) => r.slug === "task" && r.step === "merge" && r.ok === false,
  );
  // The dispatch merge and the wave-end kept-land retry both hit the moved
  // head, and neither overwrote the outside commit.
  expect(failed.length).toBeGreaterThanOrEqual(1);
  expect(failed.every((r) => r.cause?.kind === "integration-moved")).toBe(true);
  expect(causeText(failed[0]!.cause)).toMatch(/^integration-moved: expected /);
  expect(
    repo.git(["log", "-1", "--format=%s", "factory/demo"]).stdout.trim(),
  ).toBe("outside");
}

function registerAgentContainmentPart17(): void {
  it("merges a turn without parking when a pre-existing goal artifact changes", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(goalDir, "iterations/1/summary.md"),
            "# Updated summary\n",
            "utf8",
          );
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      prime: async (runtime) => {
        await runtime.store.writeFile(
          "iterations/1/summary.md",
          "# Summary\nengine wrote this\n",
        );
      },
      assert: async ({ runtime }) => {
        await expectMergedCleanly(runtime);
      },
    });
  }, 60_000);
}

/** A flow repo whose artifact store commits into the main checkout. */
function sameRepoFlow(): ReturnType<typeof setupFlowRepo> {
  const flow = setupFlowRepo();
  const config = yaml.parse(flow.repo.readFile(".factory/repo.yaml"));
  config.artifacts = { backend: "same-repo", root: ".factory/artifacts" };
  flow.repo.writeFile(".factory/repo.yaml", yaml.stringify(config));
  flow.repo.commit("same-repo artifacts");
  return flow;
}

async function sameRepoSnapshot(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
  });
  const file = task("task", { scope: ["task.txt"] });
  await writeTask(runtime, file);
  const ensured = await ensureTaskWorktree(runtime, file);
  const snapshot = await containmentSnapshot(runtime, ensured.path);
  return { runtime, ensured, snapshot };
}

function registerAgentContainmentPart20(): void {
  it("exempts a same-repo store commit that lands during the turn", async () => {
    const { repo, goal } = sameRepoFlow();
    try {
      const { runtime, ensured, snapshot } = await sameRepoSnapshot(repo, goal);
      await runtime.store.writeFile("plan.md", "# Plan\n");

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart21(): void {
  it("notes an operator commit stacked under a same-repo store commit", async () => {
    const { repo, goal } = sameRepoFlow();
    try {
      const { runtime, ensured, snapshot } = await sameRepoSnapshot(repo, goal);
      repo.writeFile("operator.txt", "operator\n");
      repo.commit("operator edit");
      await runtime.store.writeFile("plan.md", "# Plan\n");

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]!.slug).toBeUndefined();
      expect(incidents[0]!.cause?.kind).toBe("outside-change");
      expect(causeText(incidents[0]!.cause)).toContain(
        `HEAD moved in ${repo.dir}`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart22(): void {
  it("notes a main-checkout rewrite under a same-repo store commit", async () => {
    const { repo, goal } = sameRepoFlow();
    try {
      const { runtime, ensured, snapshot } = await sameRepoSnapshot(repo, goal);
      repo.git(["reset", "--soft", "HEAD~1"]);
      await runtime.store.writeFile("plan.md", "# Plan\n");

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]!.slug).toBeUndefined();
      expect(incidents[0]!.cause?.kind).toBe("outside-change");
      expect(causeText(incidents[0]!.cause)).toContain(
        `HEAD moved in ${repo.dir}`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerGoalBranchLanding(): void {
  it("exempts a goal branch move made only of store landings", async () => {
    const { repo, goal } = sameRepoFlow();
    try {
      const { runtime, ensured, snapshot } = await sameRepoSnapshot(repo, goal);
      const replay = await landStoreCommits(runtime.paths);
      expect(replay.length).toBeGreaterThan(0);
      const landed = (
        await git(runtime.paths.goalCheckout, [
          "ls-tree",
          "-r",
          "--name-only",
          "HEAD",
        ])
      ).stdout;
      expect(
        landed.split("\n").some((file) => file.endsWith("tasks/task.md")),
      ).toBe(true);
      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

/** An infra incident report whose gates list is empty; only the verdict matters here. */
const INCIDENT_REPORT = `gates: []
incident:
  verdict: red
`;

/** An infra turn writes infra.yaml while two task turns are in flight. */
async function excusedInfraWritePart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  goalDir: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(infraPath(goalDir), INCIDENT_REPORT, "utf8");
      ctx.writeOutcome(outcome({ summary: "gate timed out" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }) },
  );
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const alpha = task("alpha", { scope: ["alpha.txt"] });
  const beta = task("beta", { scope: ["beta.txt"] });
  await writeTask(runtime, alpha);
  await writeTask(runtime, beta);
  const alphaWt = await ensureTaskWorktree(runtime, alpha);
  const betaWt = await ensureTaskWorktree(runtime, beta);
  return {
    runtime,
    alphaWt,
    betaWt,
    alphaBefore: await containmentSnapshot(runtime, alphaWt.path),
    betaBefore: await containmentSnapshot(runtime, betaWt.path),
  };
}

function adjudicateInfraTimeout(runtime: KernelRuntime, worktreePath: string) {
  return adjudicateInfraChecks(
    runtime,
    1,
    "checks",
    worktreePath,
    [
      {
        name: "tests",
        ok: false,
        summary: "tests timed out after 1s",
        output: "",
        fingerprint: "infra-timeout",
        details: { kind: "infra" },
      },
    ],
    new Set(),
    { lock: true },
  );
}

function registerInfraWriteExcused(): void {
  it("excuses the infra turn's infra.yaml write for two task turns in flight", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const { runtime, alphaWt, betaWt, alphaBefore, betaBefore } =
        await excusedInfraWritePart1(repo, goal, goalDir);
      const adjudicated = await adjudicateInfraTimeout(runtime, alphaWt.path);

      expect(adjudicated.infra).toBeUndefined();
      expect(fs.existsSync(infraPath(goalDir))).toBe(true);
      expect(
        await containmentViolation(
          runtime,
          alphaWt.path,
          alphaWt.branch,
          alphaBefore,
        ),
      ).toBeUndefined();
      expect(
        await containmentViolation(
          runtime,
          betaWt.path,
          betaWt.branch,
          betaBefore,
        ),
      ).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerTaskInfraRewriteParks(): void {
  it("does not park a task turn when infra.yaml changes after the infra turn", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const { runtime, alphaWt, alphaBefore } = await excusedInfraWritePart1(
        repo,
        goal,
        goalDir,
      );
      await adjudicateInfraTimeout(runtime, alphaWt.path);
      fs.writeFileSync(infraPath(goalDir), "gates: []\n", "utf8");

      const breach = await containmentViolation(
        runtime,
        alphaWt.path,
        alphaWt.branch,
        alphaBefore,
      );
      expect(breach).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerTaskInfraWriteParks(): void {
  it("merges a task turn without parking when infra.yaml is written in goalDir", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(infraPath(goalDir), INCIDENT_REPORT, "utf8");
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "implement" }) },
        );
        scriptReviewApprove(harness);
      },
      assert: async ({ runtime }) => {
        await expectMergedCleanly(runtime);
        expect(
          (await runtime.store.listRecords()).filter(
            (r) => r.step === "containment",
          ),
        ).toHaveLength(0);
      },
    });
  }, 60_000);
}

describe("agent containment", () => {
  registerAgentContainmentPart17();

  registerAgentContainmentPart20();

  registerAgentContainmentPart21();

  registerAgentContainmentPart22();

  registerGoalBranchLanding();

  registerInfraWriteExcused();

  registerTaskInfraRewriteParks();

  registerTaskInfraWriteParks();
});
