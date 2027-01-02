import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { finishCleanResolve } from "../../src/kernel/flow-gates.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import type { TaskMeta } from "../../src/kernel/flow-types.js";
import { prepareResolve } from "../../src/kernel/merge-conflict.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { commitIn } from "./base-sync-helpers.js";
import { deriveState, task } from "./helpers.js";
import {
  commitOnBranch,
  commitWorktree,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const KERNEL = { name: "Kernel Test", email: "kernel@test" };
const SETUP_GITIGNORE = ".installed-deps\n.setup-runs\n";
const done = (summary: string) =>
  outcome({ ending: { ending: "integrate" }, summary, changeSummary: summary });

/** Installs `bun.lock` text into an untracked `.installed-deps` and logs each run. */
const INSTALL_CMD =
  "bun -e \"const fs=require('node:fs');fs.copyFileSync('bun.lock','.installed-deps');fs.appendFileSync('.setup-runs','run\\n')\"";
const FAIL_ON_V2_CMD =
  "bun -e \"const fs=require('node:fs');const s=fs.readFileSync('bun.lock','utf8');if(s.includes('v2')){console.error('install broken');process.exit(1)}fs.copyFileSync('bun.lock','.installed-deps')\"";
const LOCK_MATCHES_GATE =
  "bun -e \"const fs=require('node:fs');process.exit(fs.readFileSync('bun.lock','utf8')===fs.readFileSync('.installed-deps','utf8')?0:1)\"";
const ALL_REPOS_LOCK_MATCH_GATE =
  "bun -e \"const fs=require('node:fs');const p=require('node:path');let checked=0;for(const e of fs.readdirSync('.',{withFileTypes:true})){if(!e.isDirectory())continue;const l=p.join(e.name,'bun.lock');if(!fs.existsSync(l))continue;checked++;const d=p.join(e.name,'.installed-deps');if(!fs.existsSync(d)||fs.readFileSync(l,'utf8')!==fs.readFileSync(d,'utf8'))process.exit(1)}process.exit(checked>=2?0:1)\"";

function taskWorktree(runtime: KernelRuntime, goal: string, slug: string) {
  return path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, slug);
}

function setupRuns(worktree: string): number {
  const file = path.join(worktree, ".setup-runs");
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    .length;
}

async function recordsOf(runtime: KernelRuntime, slug: string, step: string) {
  return (await runtime.store.listRecords()).filter(
    (record) => record.slug === slug && record.step === step,
  );
}
const installedDeps = (wt: string) =>
  fs.readFileSync(path.join(wt, ".installed-deps"), "utf8");
async function runAction(
  runtime: KernelRuntime,
  file: TaskFile,
  step?: string,
) {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  return executeTaskAction(
    runtime,
    file,
    step
      ? { kind: "step", slug: file.slug, step, round: state.round }
      : { kind: "checks", slug: file.slug },
    1,
    state,
  );
}
const runStep = (runtime: KernelRuntime, file: TaskFile, step: string) =>
  runAction(runtime, file, step);
const runChecks = (runtime: KernelRuntime, file: TaskFile) =>
  runAction(runtime, file);
const meta = (slug: string): TaskMeta => ({
  iteration: 1,
  slug,
  round: 1,
  revision: 0,
});

async function makeSingleRepo(slug: string, setup: string) {
  const { repo, goal } = setupFlowRepo({
    identity: KERNEL,
    setup: [setup],
    gates: [{ id: "deps", command: LOCK_MATCHES_GATE }],
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const checkout = goalCheckout(repo, goal);
  commitIn(repo, checkout, "bun.lock", "lock-v1\n", "seed lockfile v1");
  commitIn(repo, checkout, ".gitignore", SETUP_GITIGNORE, "ignore setup");
  const file = task(slug);
  await writeTask(runtime, file);
  return { repo, goal, harness, runtime, checkout, file };
}

async function prepareSingleRepoCleanResolve(slug: string, setup: string) {
  const { repo, goal, harness, runtime, checkout, file } = await makeSingleRepo(
    slug,
    setup,
  );
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(done(`${slug} implemented`));
    return fakeTurnResult(req);
  });
  await runStep(runtime, file, "implement");
  return {
    repo,
    runtime,
    checkout,
    file,
    worktree: taskWorktree(runtime, goal, slug),
  };
}

async function seedRepoFiles(
  runtime: KernelRuntime,
  projects: Parameters<typeof makeRepoSetRuntime>[0],
  files: readonly [string, string][],
) {
  for (const [rel, content] of files) {
    await commitWorktree(
      runtime.repos[0]!,
      projects[0]!,
      runtime.repoPaths[0]!.goalCheckout,
      rel,
      content,
      `seed primary ${rel}`,
    );
    commitOnBranch(
      projects[1]!,
      runtime.repoPaths[1]!.integrationBranch,
      rel,
      content,
      `seed sibling ${rel}`,
    );
  }
}

async function prepareMultiRepoCleanResolve(
  projects: Parameters<typeof makeRepoSetRuntime>[0],
  goal: string,
  slug: string,
) {
  const runtime = await makeRepoSetRuntime(projects, goal);
  await seedRepoFiles(runtime, projects, [
    ["bun.lock", "lock-v1\n"],
    [".gitignore", SETUP_GITIGNORE],
  ]);
  const file = task(slug);
  await writeTask(runtime, file);
  const ensured = await ensureTaskWorktree(runtime, file);
  expect(ensured.error).toBeUndefined();
  const [primary, sibling] = [ensured.repos[0]!, ensured.repos[1]!];

  // Only the sibling's goal head advances its lockfile.
  commitOnBranch(
    projects[1]!,
    runtime.repoPaths[1]!.integrationBranch,
    "bun.lock",
    "lock-v2\n",
    "sibling lockfile v2",
  );
  const primaryPrepared = await prepareResolve(
    runtime,
    primary.path,
    primary.mergeConflict,
  );
  const siblingPrepared = await prepareResolve(
    runtime,
    sibling.path,
    sibling.mergeConflict,
    runtime.repoPaths[1]!,
  );
  expect(primaryPrepared.kind).toBe("clean");
  expect(siblingPrepared.kind).toBe("clean");
  return { runtime, file, primary, sibling };
}

describe("post-sync worktree setup", () => {
  it("re-runs setup after post-implement settleGates merges a lockfile update", async () => {
    const {
      repo,
      goal,
      harness,
      runtime,
      checkout,
      file: alpha,
    } = await makeSingleRepo("alpha", INSTALL_CMD);
    try {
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
      expect(installedDeps(worktree)).toBe("lock-v2\n");
      expect(setupRuns(worktree)).toBe(2);
      expect((await recordsOf(runtime, "alpha", "checks")).at(-1)?.ok).toBe(
        true,
      );

      // Re-running checks with an unchanged lockfile skips setup.
      await runChecks(runtime, alpha);
      expect(setupRuns(worktree)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("re-runs setup after pre-check and pre-turn syncs merge lockfile updates", async () => {
    const {
      repo,
      goal,
      harness,
      runtime,
      checkout,
      file: beta,
    } = await makeSingleRepo("beta", INSTALL_CMD);
    try {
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
      expect(installedDeps(worktree)).toBe("lock-v2\n");
      expect(setupRuns(worktree)).toBe(2);
      expect((await recordsOf(runtime, "beta", "checks")).at(-1)?.ok).toBe(
        true,
      );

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
    const {
      repo,
      harness,
      runtime,
      checkout,
      file: gamma,
    } = await makeSingleRepo("gamma", FAIL_ON_V2_CMD);
    try {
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
      expect(await recordsOf(runtime, "gamma", "checks")).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("skips setup when syncing hits a lockfile conflict", async () => {
    const {
      repo,
      goal,
      harness,
      runtime,
      checkout,
      file: delta,
    } = await makeSingleRepo("delta", INSTALL_CMD);
    try {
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

describe("clean resolve worktree setup", () => {
  it("re-runs setup after finishCleanResolve commits a clean lockfile merge", async () => {
    const { repo, runtime, checkout, file, worktree } =
      await prepareSingleRepoCleanResolve("epsilon", INSTALL_CMD);
    try {
      expect(setupRuns(worktree)).toBe(1);
      commitIn(repo, checkout, "bun.lock", "lock-v2\n", "goal lockfile v2");
      const prepared = await prepareResolve(runtime, worktree, undefined);
      expect(prepared.kind).toBe("clean");

      const result = await finishCleanResolve(
        runtime,
        file,
        meta("epsilon"),
        "resolve",
        worktree,
        new Set(),
        await runtime.store.listRecords(),
      );
      expect(result).toEqual({});
      expect(installedDeps(worktree)).toBe("lock-v2\n");
      expect(setupRuns(worktree)).toBe(2);
      expect((await recordsOf(runtime, "epsilon", "checks")).at(-1)?.ok).toBe(
        true,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("records a retryable setup fault instead of gating when clean resolve setup fails", async () => {
    const { repo, runtime, checkout, file, worktree } =
      await prepareSingleRepoCleanResolve("zeta", FAIL_ON_V2_CMD);
    try {
      const checksBefore = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "zeta" && record.step === "checks",
      ).length;
      commitIn(repo, checkout, "bun.lock", "lock-v2\n", "goal lockfile v2");
      const prepared = await prepareResolve(runtime, worktree, undefined);
      expect(prepared.kind).toBe("clean");

      const result = await finishCleanResolve(
        runtime,
        file,
        meta("zeta"),
        "resolve",
        worktree,
        new Set(),
        await runtime.store.listRecords(),
      );
      expect(result.infra?.cause).toBe("setup");
      expect(result.infra?.details).toContain("install broken");
      const records = await runtime.store.listRecords();
      const setupFailure = records.find(
        (record) => record.slug === "zeta" && record.step === "setup",
      );
      expect(setupFailure?.ok).toBe(false);
      expect(setupFailure?.cause?.kind).toBe("setup");
      expect(
        records.filter(
          (record) => record.slug === "zeta" && record.step === "checks",
        ),
      ).toHaveLength(checksBefore);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it.skipIf(process.platform === "win32")(
    "re-runs setup in a sibling repo after finishCleanResolve commits a clean sibling lockfile merge",
    async () => {
      const { projects, goal } = makeWorkspace(
        2,
        [{ id: "deps", command: ALL_REPOS_LOCK_MATCH_GATE }],
        [INSTALL_CMD],
      );
      try {
        const { runtime, file, primary, sibling } =
          await prepareMultiRepoCleanResolve(projects, goal, "eta");
        expect(setupRuns(primary.path)).toBe(1);
        expect(setupRuns(sibling.path)).toBe(1);

        const result = await finishCleanResolve(
          runtime,
          file,
          meta("eta"),
          "resolve",
          primary.path,
          new Set(),
          await runtime.store.listRecords(),
        );
        expect(result).toEqual({});
        expect(installedDeps(sibling.path)).toBe("lock-v2\n");
        expect(setupRuns(sibling.path)).toBe(2);
        expect(setupRuns(primary.path)).toBe(1);
        expect((await recordsOf(runtime, "eta", "checks")).at(-1)?.ok).toBe(
          true,
        );
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "names the failing sibling repo and skips gating when clean resolve setup fails",
    async () => {
      const { projects, goal } = makeWorkspace(
        2,
        [{ id: "deps", command: ALL_REPOS_LOCK_MATCH_GATE }],
        [FAIL_ON_V2_CMD],
      );
      try {
        const siblingName = path.basename(projects[1]!.dir);
        const { runtime, file, primary } = await prepareMultiRepoCleanResolve(
          projects,
          goal,
          "theta",
        );

        const result = await finishCleanResolve(
          runtime,
          file,
          meta("theta"),
          "resolve",
          primary.path,
          new Set(),
          await runtime.store.listRecords(),
        );
        expect(result.infra?.cause).toBe("setup");
        expect(result.infra?.details).toContain(`${siblingName}: `);
        expect(result.infra?.details).toContain("install broken");
        const records = await runtime.store.listRecords();
        const setupFailure = records.find(
          (record) => record.slug === "theta" && record.step === "setup",
        );
        expect(setupFailure?.ok).toBe(false);
        expect(setupFailure?.cause?.kind).toBe("setup");
        expect(setupFailure?.cause?.detail).toContain(`${siblingName}: `);
        expect(await recordsOf(runtime, "theta", "checks")).toHaveLength(0);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
  );
});
