import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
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

async function action(
  runtime: KernelRuntime,
  file: TaskFile,
  act: Parameters<typeof executeTaskAction>[2],
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(runtime, file, act, 1, state);
}

async function runStep(
  runtime: KernelRuntime,
  file: TaskFile,
  step: string,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step, round: state.round },
    1,
    state,
  );
}

async function runChecks(
  runtime: KernelRuntime,
  file: TaskFile,
): Promise<void> {
  await action(runtime, file, { kind: "checks", slug: file.slug });
}

async function runMerge(runtime: KernelRuntime, file: TaskFile): Promise<void> {
  await action(runtime, file, { kind: "merge", slug: file.slug });
}

/** The resolved `analysis` type: development work whose product may live outside git. */
function analysisTask(slug: string): TaskFile {
  return task(slug, {
    type: "analysis",
    kind: "development",
    flow: "analysis",
    nogit: true,
  });
}

function taskWorktree(runtime: KernelRuntime, goal: string, slug: string) {
  return path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, slug);
}

function branchTip(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  slug: string,
): string {
  return repo.git(["rev-parse", `factory-task/${goal}/${slug}`]).stdout.trim();
}

/** Commits of the task branch that the integration head lacks. */
function branchAhead(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  slug: string,
): string {
  return repo
    .git(["rev-list", "--count", `factory/demo..factory-task/${goal}/${slug}`])
    .stdout.trim();
}

describe("a nogit branch syncs only once it carries commits", () => {
  it(
    "syncs a committing analysis before checks and review, then merges it",
    analysisCommitsSyncThenMerge,
  );
  it(
    "leaves a no-commit analysis unsynced and finishes it without merging",
    analysisWithoutCommitsSkipsSync,
  );
  it(
    "routes a committing analysis's checks-time conflict to the sync-conflict path",
    analysisConflictRecordsSyncConflict,
  );
});

async function analysisCommitsSyncThenMerge(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const probe = analysisTask("probe");
    await writeTask(runtime, probe);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "analysis.md"), "# Demarcation\n");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "committed the analysis",
          changeSummary: "add analysis.md",
        }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, probe, "implement");

    // Another task lands after the analysis branch was cut.
    const beforeChecks = commitIn(
      repo,
      checkout,
      "moved-before-checks.txt",
      "later\n",
      "factory: merge later task",
    );
    await runChecks(runtime, probe);
    const worktree = taskWorktree(runtime, goal, "probe");
    expect(fs.existsSync(path.join(worktree, "moved-before-checks.txt"))).toBe(
      true,
    );
    expect(
      repo.git(
        [
          "merge-base",
          "--is-ancestor",
          beforeChecks,
          branchTip(repo, goal, "probe"),
        ],
        {
          allowFail: true,
        },
      ).code,
    ).toBe(0);

    // A second landing before the review turn reaches the reviewer's tree.
    const beforeReview = commitIn(
      repo,
      checkout,
      "moved-before-review.txt",
      "later\n",
      "factory: merge another task",
    );
    const seen = { moved: false };
    harness.script((req, ctx) => {
      seen.moved = fs.existsSync(
        path.join(req.cwd!, "moved-before-review.txt"),
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve analysis",
        }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, probe, "review");
    expect(seen.moved).toBe(true);
    expect(
      repo.git(
        [
          "merge-base",
          "--is-ancestor",
          beforeReview,
          branchTip(repo, goal, "probe"),
        ],
        {
          allowFail: true,
        },
      ).code,
    ).toBe(0);

    await runMerge(runtime, probe);
    expect((await deriveState(runtime)).tasks.probe!.status).toBe("merged");
    expect(repo.git(["cat-file", "-e", "factory/demo:analysis.md"]).code).toBe(
      0,
    );
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function analysisWithoutCommitsSkipsSync(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const probe = analysisTask("probe");
    await writeTask(runtime, probe);
    harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "weighed the options",
          changeSummary: "analyze options",
        }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, probe, "implement");

    // Two landings after the branch was cut never reach it: the skip is what
    // keeps a no-commit branch from looking like a landing of its own.
    commitIn(
      repo,
      checkout,
      "moved-before-checks.txt",
      "later\n",
      "factory: merge later task",
    );
    await runChecks(runtime, probe);
    expect(branchAhead(repo, goal, "probe")).toBe("0");

    const beforeReview = commitIn(
      repo,
      checkout,
      "moved-before-review.txt",
      "later\n",
      "factory: merge another task",
    );
    const seen = { moved: false };
    harness.script((req, ctx) => {
      seen.moved = fs.existsSync(
        path.join(req.cwd!, "moved-before-review.txt"),
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve analysis",
        }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, probe, "review");
    expect(seen.moved).toBe(false);
    expect(branchAhead(repo, goal, "probe")).toBe("0");

    await runMerge(runtime, probe);
    expect((await deriveState(runtime)).tasks.probe!.status).toBe("finished");
    expect(repo.git(["rev-parse", "factory/demo"]).stdout.trim()).toBe(
      beforeReview,
    );
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function analysisConflictRecordsSyncConflict(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const probe = analysisTask("probe");
    await writeTask(runtime, probe);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "analysis.md"), "# Demarcation\n");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "committed the analysis",
          changeSummary: "add analysis.md",
        }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, probe, "implement");
    const checksBefore = (await runtime.store.listRecords()).filter(
      (record) => record.slug === "probe" && record.step === "checks",
    );

    // The goal head adds the same path with different content: the sync merge
    // conflicts, and the checks step must hand it to the sync-conflict path
    // instead of gating the unmerged tree.
    commitIn(
      repo,
      checkout,
      "analysis.md",
      "# Other demarcation\n",
      "factory: merge clashing analysis",
    );
    await runChecks(runtime, probe);

    const records = await runtime.store.listRecords();
    const sync = records.find(
      (record) => record.slug === "probe" && record.step === "sync",
    );
    expect(sync?.cause?.kind).toBe("base-conflict");
    expect(sync?.cause?.detail).toContain("analysis.md");
    // Adjudication of the conflict is the extra dev turn's: no gate run on the
    // unmerged tree and no park.
    expect(
      records.filter(
        (record) => record.slug === "probe" && record.step === "checks",
      ),
    ).toHaveLength(checksBefore.length);
    expect(
      records.find(
        (record) => record.slug === "probe" && record.step === "park",
      ),
    ).toBeUndefined();
    expect(
      repo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
        cwd: taskWorktree(runtime, goal, "probe"),
        allowFail: true,
      }).code,
    ).toBe(0);
  } finally {
    cleanupFlowRepo(repo);
  }
}
