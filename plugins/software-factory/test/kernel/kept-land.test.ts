import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { runKeptLand } from "../../src/kernel/integrate.js";
import { runSteward } from "../../src/kernel/steward.js";
import type { Cause, KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import {
  implementThenLand,
  scriptImplementApprove,
  stateOf,
} from "./continuation-helpers.js";
import { cause, causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** Appends an agent review turn approving `commit`. */
async function approveAt(
  runtime: KernelRuntime,
  slug: string,
  commit: string,
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, slug, round: 1, step: "review", actor: "agent", commit },
    {
      ok: true,
      outcome: {
        ending: { ending: "integrate" },
        summary: "ok",
        verdict: "approve",
        concerns: [],
        forward: [],
      },
    },
  );
}

/** Appends a script park record carrying `parkCause`. */
async function parkAt(
  runtime: KernelRuntime,
  slug: string,
  commit: string,
  parkCause: Cause,
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, slug, round: 1, step: "park", actor: "script", commit },
    { ok: true, cause: parkCause },
  );
}

/** The reported failure for a kept branch that does not exist. */
async function expectMissingBranchRecord(runtime: KernelRuntime) {
  const result = await runKeptLand(runtime, 1);
  expect(result.attempted).toContain("task");
  expect(result.landed).not.toContain("task");

  const records = await runtime.store.listRecords();
  const keptLand = records.find(
    (r) => r.slug === "task" && r.step === "kept-land" && r.iteration === 1,
  );
  expect(keptLand).toBeDefined();
  expect(keptLand?.ok).toBe(false);
  expect(causeText(keptLand?.cause)).toContain("does not exist");
}

/** Two identical merge-gate reds after the tip: kept-land skips the attempt. */
async function expectDeterministicSkip(runtime: KernelRuntime, tip: string) {
  await parkAt(runtime, "deterministic", tip, cause("gates: unit (exit 1)"));
  const red = {
    ok: false,
    checks: [
      {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "",
        fingerprint: "unit",
      },
    ],
  };
  for (const _ of [0, 1]) {
    await runtime.store.appendRecord(
      {
        iteration: 1,
        slug: "deterministic",
        round: 1,
        step: "merge-checks",
        actor: "script",
      },
      red,
    );
  }

  const result = await runKeptLand(runtime, 1);
  expect(result.attempted).toContain("deterministic");
  expect(result.landed).not.toContain("deterministic");

  const records = await runtime.store.listRecords();
  const skipped = records.filter(
    (r) => r.slug === "deterministic" && r.step === "kept-land",
  );
  expect(skipped).toHaveLength(1);
  expect(skipped[0]?.ok).toBe(true);
  expect(skipped[0]?.cause).toEqual(cause("skipped: deterministic-red"));
  expect(
    records.filter((r) => r.slug === "deterministic" && r.step === "merge"),
  ).toHaveLength(0);
}

/** Kept-land cannot land the conflict; the steward's turn resolves and lands it. */
async function expectConflictHandover(
  runtime: KernelRuntime,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
) {
  const kept = await runKeptLand(runtime, 1);
  expect(kept.attempted).toContain("alpha");
  expect(kept.landed).not.toContain("alpha");

  const steward = await runSteward(runtime, 1);
  expect(steward.landed).toContain("alpha");
  expect((await stateOf(runtime)).tasks.alpha?.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:shared.txt"]).stdout.trim()).toBe(
    "resolved",
  );

  const records = await runtime.store.listRecords();
  const keptRecords = records.filter(
    (r) => r.slug === "alpha" && r.step === "kept-land",
  );
  expect(keptRecords).toHaveLength(1);
  expect(keptRecords[0]?.cause?.kind).toBe("conflict");
  const stewardTurns = records.filter(
    (r) => r.slug === "alpha" && r.step === "steward" && r.actor === "agent",
  );
  expect(stewardTurns).toHaveLength(1);
}

describe("kept-land", () => {
  it("writes a kept-land record when branch does not exist", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      const commit = repo.git(["rev-parse", "main"]).stdout.trim();
      await approveAt(runtime, "task", commit);
      await parkAt(runtime, "task", commit, cause("parked"));

      await expectMissingBranchRecord(runtime);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("finishes a kept branch already on the head without a merge", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured?.error).toBeUndefined();
      const tip = repo
        .git(["rev-parse", "factory-task/demo/task"])
        .stdout.trim();
      await approveAt(runtime, "task", tip);
      await parkAt(
        runtime,
        "task",
        tip,
        cause("no-progress: task branch has no changes since dispatch"),
      );

      const result = await runKeptLand(runtime, 1);
      expect(result.landed).toContain("task");

      const records = await runtime.store.listRecords();
      const keptLand = records.find(
        (r) => r.slug === "task" && r.step === "kept-land" && r.iteration === 1,
      );
      expect(keptLand).toBeDefined();
      expect(keptLand?.ok).toBe(true);
      expect(causeText(keptLand?.cause)).toContain("already on the head");
      expect(
        records.some((r) => r.slug === "task" && r.step === "finish" && r.ok),
      ).toBe(true);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "merge"),
      ).toHaveLength(0);
      expect((await stateOf(runtime)).tasks.task?.status).toBe("finished");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("skips a red that already proved deterministic on the tip", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptImplementApprove(harness, "feature.txt", "feature\n");
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("deterministic", { scope: ["feature.txt"] });
      await writeTask(runtime, file);
      await implementThenLand(runtime, file, ["implement", "review"], repo);
      const tip = repo
        .git(["rev-parse", "factory-task/demo/deterministic"])
        .stdout.trim();

      await expectDeterministicSkip(runtime, tip);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("hands a conflicting kept branch to the steward at wave end", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptImplementApprove(harness, "shared.txt", "alpha\n");
      scriptConflictSteward(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha", { scope: ["shared.txt"] });
      await writeTask(runtime, file);
      await implementThenLand(runtime, file, ["implement", "review"], repo);
      const tip = repo
        .git(["rev-parse", "factory-task/demo/alpha"])
        .stdout.trim();
      await parkAt(runtime, "alpha", tip, cause("gates: unit (exit 1)"));
      await moveHeadUnder(runtime, repo);

      await expectConflictHandover(runtime, repo);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("lands two kept candidates in one pass", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptImplementApprove(harness, "alpha.txt", "alpha\n");
      scriptImplementApprove(harness, "beta.txt", "beta\n");
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alphaFile = task("alpha", { scope: ["alpha.txt"] });
      const betaFile = task("beta", { scope: ["beta.txt"] });
      await writeTask(runtime, alphaFile);
      await writeTask(runtime, betaFile);
      await implementThenLand(
        runtime,
        alphaFile,
        ["implement", "review"],
        repo,
      );
      // No concurrent landing for beta — the first task's concurrent
      // commit already moved the head, and a second identical one has
      // nothing to commit.
      for (const step of ["implement", "review"] as const) {
        const state = await stateOf(runtime);
        await executeTaskAction(
          runtime,
          betaFile,
          { kind: "step", slug: "beta", step, round: 1 },
          1,
          state.tasks.beta!,
        );
      }
      const alphaTip = repo
        .git(["rev-parse", "factory-task/demo/alpha"])
        .stdout.trim();
      const betaTip = repo
        .git(["rev-parse", "factory-task/demo/beta"])
        .stdout.trim();
      await parkAt(runtime, "alpha", alphaTip, cause("gates: unit (exit 1)"));
      await parkAt(runtime, "beta", betaTip, cause("gates: unit (exit 1)"));

      const kept = await runKeptLand(runtime, 1);
      expect(kept.landed).toEqual(["alpha", "beta"]);
      expect(kept.attempted).toEqual(["alpha", "beta"]);

      const state = await stateOf(runtime);
      expect(state.tasks.alpha?.status).toBe("merged");
      expect(state.tasks.beta?.status).toBe("merged");
      expect(repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim()).toBe(
        "alpha",
      );
      expect(repo.git(["show", "factory/demo:beta.txt"]).stdout.trim()).toBe(
        "beta",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a parked branch whose approving review moved the tree", async () => {
    // Opt review into git: write to keep exercising kept-land's verdict-edit refusal.
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          "implement-review": {
            steps: [{ id: "review", git: "write" }],
          },
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "feature.txt"),
            "feature\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add feature.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "comparison.yaml"),
            "stray: true\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved with a stray comparison file",
              verdict: "approve",
              changeSummary: "add feature.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "review" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["feature.txt", "comparison.yaml"] });
      await writeTask(runtime, file);
      for (const step of ["implement", "review"]) {
        const state = await stateOf(runtime);
        await executeTaskAction(
          runtime,
          file,
          { kind: "step", slug: "task", step, round: 1 },
          1,
          state.tasks.task!,
        );
      }
      const tip = repo
        .git(["rev-parse", "factory-task/demo/task"])
        .stdout.trim();
      expect(repo.git(["show", `${tip}:comparison.yaml`]).stdout).toContain(
        "stray: true",
      );
      await parkAt(runtime, "task", tip, {
        kind: "verdict-edit",
        detail: "the review changed the tree",
      });

      const result = await runKeptLand(runtime, 1);
      expect(result.attempted).not.toContain("task");
      expect(result.landed).not.toContain("task");
      const records = await runtime.store.listRecords();
      expect(
        records.filter((r) => r.slug === "task" && r.step === "kept-land"),
      ).toHaveLength(0);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "merge"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

/** The steward turn that resolves the shared file's conflict. */
function scriptConflictSteward(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "shared.txt"), "resolved\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "steward resolved the conflict" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "steward" }) },
  );
}

/** Moves the integration head under the parked branch on the shared file. */
async function moveHeadUnder(
  runtime: KernelRuntime,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
): Promise<void> {
  const checkout = runtime.paths.goalCheckout;
  fs.writeFileSync(path.join(checkout, "shared.txt"), "integration\n", "utf8");
  repo.git(["add", "shared.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent integration change"], {
    cwd: checkout,
  });
}
