import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { Repo } from "../../src/core/git/repo.js";
import { baselineScratchPath } from "../../src/kernel/baseline-reuse.js";
import {
  loadConfigs,
  resolveGoalRepos,
  toLimits,
} from "../../src/kernel/config.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  type EnsuredWorktree,
  ensureTaskWorktree,
  goalHeadScratchPath,
  repoTaskWorktreePath,
  resetMergeScratch,
  sweepWorktrees,
  taskWorktreesRoot,
  testerScratchPath,
  testerScratchRoot,
} from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import {
  cleanupProbe,
  countCwd,
  gateLines,
  makeProbe,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome as typedOutcome } from "./test-env.js";

/** A runtime over the manifest repo's repo set, built as a launch builds it. */
async function makeRepoSetRuntime(
  app: TmpRepo,
  goal: string,
): Promise<KernelRuntime> {
  const configs = loadConfigs(app.dir);
  const { paths, repoPaths } = resolveGoalRepos(configs, app.dir, goal);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  await store.ensureLayout();
  const repos = repoPaths.map(
    (entry) =>
      new Repo({
        mainRoot: entry.repoRoot,
        worktreeRoot: entry.worktreeRoot,
        identity: configs.repo.identity,
      }),
  );
  return {
    paths,
    configs,
    repo: repos[0]!,
    repos,
    repoPaths,
    store,
    harnesses: new Map(),
    prompts: loadPrompts(configs.process, app.dir, {
      aliases: configs.run.aliases,
      run: configs.run,
    }),
    limits: toLimits(configs),
    exhaustedPools: new Map(),
    failedTiers: new Map(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
  };
}

async function markMerged(runtime: KernelRuntime, slug: string): Promise<void> {
  await runtime.store.records.append(
    { iteration: 1, step: "merge", round: 1, actor: "script", slug },
    { ok: true },
  );
}

describe("multi-repo task worktrees", () => {
  it.skipIf(process.platform === "win32")(
    "creates one worktree per repo, sets up each, gates once in the combined parent and sweeps both",
    async () => {
      const setupProbe = makeProbe("factory-multirepo-setup-");
      const gateProbe = makeProbe("factory-multirepo-gate-");
      const { projects, goal } = makeWorkspace(
        2,
        [{ id: "cwd", command: countCwd(gateProbe) }],
        [countCwd(setupProbe)],
      );
      const app = projects[0]!;
      try {
        const runtime = await makeRepoSetRuntime(app, goal);
        for (const repo of projects)
          repo.createBranch(runtime.paths.integrationBranch);
        const file = task("alpha");
        await runtime.store.writeTask(file);

        const ensured = await ensureTaskWorktree(runtime, file);
        expect(ensured.error).toBeUndefined();
        const root = taskWorktreesRoot(runtime, "alpha");
        expect(ensured.combinedPath).toBe(root);
        expect(ensured.repos).toHaveLength(2);
        const worktrees = ensured.repos.map((entry, index) => {
          const paths = runtime.repoPaths[index]!;
          expect(entry.repoRoot).toBe(paths.repoRoot);
          expect(entry.path).toBe(
            repoTaskWorktreePath(runtime, "alpha", paths),
          );
          expect(fs.existsSync(entry.path)).toBe(true);
          expect(entry.path.startsWith(`${root}${path.sep}`)).toBe(true);
          return entry.path;
        });
        expect(new Set(worktrees).size).toBe(2);
        expect(ensured.path).toBe(worktrees[0]!);
        // Setup ran in each repo's own worktree.
        expect(gateLines(setupProbe).sort()).toEqual([...worktrees].sort());
        // Every repo holds the task branch at its worktree head.
        for (const [index, repo] of projects.entries()) {
          expect(
            repo
              .git(["rev-parse", "HEAD"], { cwd: worktrees[index]! })
              .stdout.trim(),
          ).toBe(
            repo.git(["rev-parse", "factory-task/multi/alpha"]).stdout.trim(),
          );
        }

        await runTaskGates(
          runtime,
          file,
          { iteration: 1, slug: "alpha", round: 1 },
          ensured.path,
          new Set(),
          await runtime.store.listRecords(),
        );
        // One gate run, in the combined parent, never once per repo.
        expect(gateLines(gateProbe)).toEqual([root]);
        const checks = (await runtime.store.listRecords()).find(
          (record) => record.step === "checks",
        )!;
        expect(checks.checks?.map((check) => check.name)).toEqual(["cwd"]);
        expect(
          checks.checks?.map(
            (check) =>
              (check.details as { roots?: string[] } | undefined)?.roots,
          ),
        ).toEqual([[root]]);

        await markMerged(runtime, "alpha");
        const removed = await sweepWorktrees(runtime);
        expect(removed.sort()).toEqual([...worktrees].sort());
        for (const worktree of worktrees)
          expect(fs.existsSync(worktree)).toBe(false);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
        cleanupProbe(setupProbe);
        cleanupProbe(gateProbe);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "sweeps a repo-xml tree only when its task is terminal and every repo is clean",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      const app = projects[0]!;
      try {
        const runtime = await makeRepoSetRuntime(app, goal);
        for (const repo of projects)
          repo.createBranch(runtime.paths.integrationBranch);
        const trees = new Map<string, EnsuredWorktree>();
        for (const file of [task("parked"), task("merged"), task("dirty")]) {
          await runtime.store.writeTask(file);
          const ensured = await ensureTaskWorktree(runtime, file);
          expect(ensured.error).toBeUndefined();
          trees.set(file.slug, ensured);
        }
        await runtime.store.records.append(
          {
            iteration: 1,
            step: "park",
            round: 1,
            actor: "script",
            slug: "parked",
          },
          { ok: false },
        );
        await markMerged(runtime, "merged");
        await markMerged(runtime, "dirty");
        // Uncommitted work in one repo does not keep a terminal task's tree (every turn end commits):
        fs.writeFileSync(
          path.join(trees.get("dirty")!.repos[1]!.path, "uncommitted.txt"),
          "keep me\n",
          "utf8",
        );

        const head = app.git(["rev-parse", "HEAD"]).stdout.trim();
        const mergeScratch = await resetMergeScratch(runtime, head);
        const testerScratch = path.join(
          path.dirname(runtime.paths.goalCheckout),
          `${goal}-tester`,
        );
        app.git(["worktree", "add", "--detach", testerScratch, "HEAD"]);

        const removed = await sweepWorktrees(runtime);
        for (const entry of trees.get("parked")!.repos)
          expect(fs.existsSync(entry.path)).toBe(true);
        for (const slug of ["merged", "dirty"]) {
          for (const entry of trees.get(slug)!.repos) {
            expect(fs.existsSync(entry.path)).toBe(false);
            expect(removed).toContain(canonicalPath(entry.path));
          }
        }
        expect(fs.existsSync(mergeScratch)).toBe(false);
        // The tester scratch is a setup cache while the goal runs.
        expect(fs.existsSync(testerScratch)).toBe(true);
        for (const repo of projects) {
          for (const slug of ["parked", "dirty", "merged"]) {
            expect(
              repo.git([
                "rev-parse",
                "--verify",
                "--quiet",
                `refs/heads/factory-task/${goal}/${slug}`,
              ]).code,
            ).toBe(0);
          }
        }

        await runtime.store.records.append(
          { iteration: 1, step: "architect", round: 1, actor: "agent" },
          { outcome: typedOutcome({ summary: "goal met", decision: "done" }) },
        );
        await sweepWorktrees(runtime);
        expect(fs.existsSync(testerScratch)).toBe(false);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "sweeps every repo's tester and baseline scratch once the goal is over",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      try {
        const runtime = await makeRepoSetRuntime(projects[0]!, goal);
        for (const repo of projects)
          repo.createBranch(runtime.paths.integrationBranch);
        const testers = runtime.repoPaths.map((paths) =>
          testerScratchPath(runtime, paths),
        );
        const baselines = runtime.repoPaths.map((paths) =>
          baselineScratchPath(
            runtime.configs,
            paths.repoRoot,
            runtime.paths.goalDir,
            paths.goalCheckout,
          ),
        );
        const goalHeads = runtime.repoPaths.map((paths) =>
          goalHeadScratchPath(runtime, paths),
        );
        // The old layout: one flat tester worktree, not nested per repo.
        const oldTester = testerScratchRoot(runtime);
        expect(testers).not.toContain(oldTester);
        const added = [
          ...testers.map((dir, index) => [projects[index]!, dir] as const),
          ...baselines.map((dir, index) => [projects[index]!, dir] as const),
          ...goalHeads.map((dir, index) => [projects[index]!, dir] as const),
        ];
        const addAll = (): void => {
          for (const [repo, dir] of added)
            repo.git(["worktree", "add", "--detach", dir, "HEAD"]);
        };
        addAll();

        await sweepWorktrees(runtime);
        for (const [, dir] of added) expect(fs.existsSync(dir)).toBe(true);

        await runtime.store.records.append(
          { iteration: 1, step: "architect", round: 1, actor: "agent" },
          { outcome: typedOutcome({ summary: "goal met", decision: "done" }) },
        );
        const removed = await sweepWorktrees(runtime);
        for (const [repo, dir] of added) {
          expect(fs.existsSync(dir)).toBe(false);
          expect(removed).toContain(canonicalPath(dir));
          expect(
            repo.git(["worktree", "list", "--porcelain"]).stdout,
          ).not.toContain(`worktree ${canonicalPath(dir)}
`);
        }

        // A pre-existing single scratch at the tester root goes too.
        projects[0]!.git(["worktree", "add", "--detach", oldTester, "HEAD"]);
        await sweepWorktrees(runtime);
        expect(fs.existsSync(oldTester)).toBe(false);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "recreates a repo-xml tree whose registration outlived its directory",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      const app = projects[0]!;
      try {
        const runtime = await makeRepoSetRuntime(app, goal);
        for (const repo of projects)
          repo.createBranch(runtime.paths.integrationBranch);
        const file = task("alpha");
        await runtime.store.writeTask(file);
        const first = await ensureTaskWorktree(runtime, file);
        expect(first.error).toBeUndefined();
        const doomed = first.repos[1]!;
        // Registration outlives the directory: registration alone must not be
        // trusted as proof the tree exists.
        removeTreeSync(doomed.path);
        expect(fs.existsSync(doomed.path)).toBe(false);

        const second = await ensureTaskWorktree(runtime, file);
        expect(second.error).toBeUndefined();
        expect(second.repos[0]!.created).toBe(false);
        const recreated = second.repos[1]!;
        expect(recreated.path).toBe(doomed.path);
        expect(recreated.created).toBe(true);
        expect(fs.existsSync(recreated.path)).toBe(true);
        expect(
          projects[1]!.git(["rev-parse", "HEAD"], { cwd: recreated.path }).code,
        ).toBe(0);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps one worktree and one gate run for a one-project manifest",
    async () => {
      const gateProbe = makeProbe("factory-multirepo-solo-");
      const { projects, goal } = makeWorkspace(1, [
        { id: "cwd", command: countCwd(gateProbe) },
      ]);
      const app = projects[0]!;
      try {
        const runtime = await makeRepoSetRuntime(app, goal);
        app.createBranch(runtime.paths.integrationBranch);
        const file = task("solo");
        const ensured = await ensureTaskWorktree(runtime, file);
        expect(ensured.error).toBeUndefined();
        expect(ensured.repos).toHaveLength(1);
        expect(ensured.combinedPath).toBe(taskWorktreesRoot(runtime, "solo"));
        expect(ensured.path).toBe(ensured.combinedPath);
        // The pre-manifest single-repo path, unchanged.
        expect(ensured.path).toBe(
          path.join(runtime.paths.worktreeRoot, "multi-tasks", "solo"),
        );

        await runTaskGates(
          runtime,
          file,
          { iteration: 1, slug: "solo", round: 1 },
          ensured.path,
          new Set(),
          await runtime.store.listRecords(),
        );
        expect(gateLines(gateProbe)).toEqual([ensured.path]);
      } finally {
        cleanupFlowRepo(app);
        cleanupProbe(gateProbe);
      }
    },
  );
});
