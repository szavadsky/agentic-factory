import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import type { TaskMeta } from "../../src/kernel/flow-types.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { commitIn } from "./base-sync-helpers.js";
import { deriveState, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const KERNEL = { name: "Kernel Test", email: "kernel@test" };
const done = (summary: string) =>
  outcome({ ending: { ending: "integrate" }, summary, changeSummary: summary });

/** Installs `bun.lock` text into an untracked `.installed-deps` and logs each run. */
const INSTALL_CMD =
  "bun -e \"const fs=require('node:fs');fs.copyFileSync('bun.lock','.installed-deps');fs.appendFileSync('.setup-runs','run\\n')\"";
const FAIL_ON_V2_CMD =
  "bun -e \"const fs=require('node:fs');const s=fs.readFileSync('bun.lock','utf8');if(s.includes('v2')){console.error('install broken');process.exit(1)}fs.copyFileSync('bun.lock','.installed-deps')\"";
const LOCK_MATCHES_GATE =
  "bun -e \"const fs=require('node:fs');process.exit(fs.readFileSync('bun.lock','utf8')===fs.readFileSync('.installed-deps','utf8')?0:1)\"";

function taskWorktree(runtime: KernelRuntime, goal: string, slug: string) {
  return path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, slug);
}

function setupRuns(worktree: string): number {
  const file = path.join(worktree, ".setup-runs");
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    .length;
}

async function runStep(
  runtime: KernelRuntime,
  file: TaskFile,
  step: string,
  iteration = 1,
) {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  return executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step, round: state.round },
    iteration,
    state,
  );
}

async function runChecks(
  runtime: KernelRuntime,
  file: TaskFile,
  iteration = 1,
) {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  return executeTaskAction(
    runtime,
    file,
    { kind: "checks", slug: file.slug },
    iteration,
    state,
  );
}

const meta = (slug: string): TaskMeta => ({
  iteration: 1,
  slug,
  round: 1,
  revision: 0,
});

describe("post-sync worktree setup", () => {
  it("re-runs setup after post-implement settleGates merges a lockfile update", async () => {
    const { repo, goal } = setupFlowRepo({
      identity: KERNEL,
      setup: [INSTALL_CMD],
      gates: [{ id: "deps", command: LOCK_MATCHES_GATE }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      commitIn(repo, checkout, "bun.lock", "lock-v1\n", "seed lockfile v1");
      const alpha = task("alpha");
      await writeTask(runtime, alpha);

      harness.script((req, ctx) => {
        // Goal advances while implement runs, adding a dependency to bun.lock.
        commitIn(
          repo,
          checkout,
          "bun.lock",
          "lock-v2\n",
          "factory: add dependency",
        );
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
        ctx.writeOutcome(done("alpha implemented"));
        return fakeTurnResult(req);
      });
      await runStep(runtime, alpha, "implement");

      const worktree = taskWorktree(runtime, goal, "alpha");
      expect(
        fs.readFileSync(path.join(worktree, ".installed-deps"), "utf8"),
      ).toBe("lock-v2\n");
      expect(setupRuns(worktree)).toBe(2);
      const checks = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "alpha" && record.step === "checks",
      );
      expect(checks.at(-1)?.ok).toBe(true);

      // Re-running checks with an unchanged lockfile skips setup.
      await runChecks(runtime, alpha);
      expect(setupRuns(worktree)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("re-runs setup after pre-check and pre-turn syncs merge lockfile updates", async () => {
    const { repo, goal } = setupFlowRepo({
      identity: KERNEL,
      setup: [INSTALL_CMD],
      gates: [{ id: "deps", command: LOCK_MATCHES_GATE }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      commitIn(repo, checkout, "bun.lock", "lock-v1\n", "seed lockfile v1");
      const beta = task("beta");
      await writeTask(runtime, beta);

      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(done("beta implemented"));
        return fakeTurnResult(req);
      });
      await runStep(runtime, beta, "implement");
      const worktree = taskWorktree(runtime, goal, "beta");
      expect(setupRuns(worktree)).toBe(1);

      // Pre-check sync sees lockfile v2.
      commitIn(repo, checkout, "bun.lock", "lock-v2\n", "goal lockfile v2");
      await runChecks(runtime, beta);
      expect(
        fs.readFileSync(path.join(worktree, ".installed-deps"), "utf8"),
      ).toBe("lock-v2\n");
      expect(setupRuns(worktree)).toBe(2);
      const checks = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "beta" && record.step === "checks",
      );
      expect(checks.at(-1)?.ok).toBe(true);

      // Pre-turn sync sees lockfile v3 before the review agent runs.
      commitIn(repo, checkout, "bun.lock", "lock-v3\n", "goal lockfile v3");
      let installedInReview = "";
      harness.script((req, ctx) => {
        installedInReview = fs.readFileSync(
          path.join(req.cwd!, ".installed-deps"),
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      await runStep(runtime, beta, "review");
      expect(installedInReview).toBe("lock-v3\n");
      expect(setupRuns(worktree)).toBe(3);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("records a retryable setup fault instead of gating when post-sync setup fails", async () => {
    const { repo, goal } = setupFlowRepo({
      identity: KERNEL,
      setup: [FAIL_ON_V2_CMD],
      gates: [{ id: "deps", command: LOCK_MATCHES_GATE }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      commitIn(repo, checkout, "bun.lock", "lock-v1\n", "seed lockfile v1");
      const gamma = task("gamma");
      await writeTask(runtime, gamma);

      harness.script((req, ctx) => {
        commitIn(repo, checkout, "bun.lock", "lock-v2\n", "goal lockfile v2");
        fs.writeFileSync(path.join(req.cwd!, "gamma.txt"), "gamma\n", "utf8");
        ctx.writeOutcome(done("gamma implemented"));
        return fakeTurnResult(req);
      });
      const result = await runStep(runtime, gamma, "implement");

      expect(result.infra?.cause).toBe("setup");
      expect(result.infra?.details).toContain("install broken");
      const records = await runtime.store.listRecords();
      const setupFailure = records.find(
        (record) => record.slug === "gamma" && record.step === "setup",
      );
      expect(setupFailure?.ok).toBe(false);
      expect(setupFailure?.cause?.kind).toBe("setup");
      // The gate must not run against the stale v1 install.
      expect(
        records.filter(
          (record) => record.slug === "gamma" && record.step === "checks",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("skips setup when syncing hits a lockfile conflict", async () => {
    const { repo, goal } = setupFlowRepo({
      identity: KERNEL,
      setup: [INSTALL_CMD],
      gates: [{ id: "deps", command: LOCK_MATCHES_GATE }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      commitIn(repo, checkout, "bun.lock", "lock-v1\n", "seed lockfile v1");
      const delta = task("delta");
      await writeTask(runtime, delta);

      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "bun.lock"), "task-v2\n", "utf8");
        ctx.writeOutcome(done("delta edited lockfile"));
        return fakeTurnResult(req);
      });
      await runStep(runtime, delta, "implement");
      const worktree = taskWorktree(runtime, goal, "delta");
      // Initial setup ran once; settleGates saw current with task-v2 (2).
      const runsBeforeConflict = setupRuns(worktree);

      commitIn(repo, checkout, "bun.lock", "goal-v2\n", "goal edited lockfile");
      const synced = await syncTaskBranch(runtime, meta("delta"), {
        path: worktree,
      });
      expect(synced.kind).toBe("conflict");
      expect(setupRuns(worktree)).toBe(runsBeforeConflict);
      expect(
        fs.readFileSync(path.join(worktree, ".installed-deps"), "utf8"),
      ).toBe("task-v2\n");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
