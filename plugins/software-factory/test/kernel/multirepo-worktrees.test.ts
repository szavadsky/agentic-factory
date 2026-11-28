import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { Repo } from "../../src/core/git/repo.js";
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
  ensureTaskWorktree,
  repoTaskWorktreePath,
  sweepWorktrees,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, setupFlowRepo } from "./s2-helpers.js";

interface Probe {
  dir: string;
  log: string;
}

interface Workspace {
  /** The manifest repo first, then one repo per sibling project. */
  projects: TmpRepo[];
  goal: string;
}

function makeProbe(prefix: string): Probe {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, log: path.join(dir, "cwd.log") };
}

function probeLines(probe: Probe): string[] {
  try {
    return fs
      .readFileSync(probe.log, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

function cleanupProbe(probe: Probe): void {
  fs.rmSync(probe.dir, { recursive: true, force: true });
}

const quote = (value: string): string => `'${value}'`;

function recordCwd(probe: Probe): string {
  return `echo "$PWD" >> ${quote(probe.log)}`;
}

/** The manifest lists each project by its workspace-relative checkout path. */
function manifestXml(projects: readonly TmpRepo[]): string {
  const entries = projects.map((repo) => {
    const name = path.basename(repo.dir);
    return `  <project name="${name}" path="${name}" />`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <default revision="main" />
${entries.join("\n")}
</manifest>
`;
}

/**
 * A workspace whose repos are siblings of the manifest repo, as the manifest
 * resolver expects. The manifest repo carries the config the kernel loads.
 */
function makeWorkspace(opts: {
  projects: number;
  gates: { id: string; command: string }[];
  setup?: string[];
}): Workspace {
  const { repo: app, goal } = setupFlowRepo({
    goal: "multi",
    gates: opts.gates,
    setup: opts.setup ?? [],
  });
  const parent = path.dirname(app.dir);
  const siblings = Array.from({ length: opts.projects - 1 }, () =>
    createTmpRepo({ dir: fs.mkdtempSync(path.join(parent, "sibling-")) }),
  );
  const projects = [app, ...siblings];
  app.writeFile("repos.xml", manifestXml(projects));
  app.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      manifest: "repos.xml",
      setup: opts.setup ?? [],
      gates: opts.gates,
    }),
  );
  app.commit("repo manifest");
  return { projects, goal };
}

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
    failedTiers: new Set(),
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
  it("creates one worktree per repo, sets up each, gates once in the combined parent and sweeps both", async () => {
    const setupProbe = makeProbe("factory-multirepo-setup-");
    const gateProbe = makeProbe("factory-multirepo-gate-");
    const { projects, goal } = makeWorkspace({
      projects: 2,
      gates: [{ id: "cwd", command: recordCwd(gateProbe) }],
      setup: [recordCwd(setupProbe)],
    });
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
        expect(entry.path).toBe(repoTaskWorktreePath(runtime, "alpha", paths));
        expect(fs.existsSync(entry.path)).toBe(true);
        expect(entry.path.startsWith(`${root}${path.sep}`)).toBe(true);
        return entry.path;
      });
      expect(new Set(worktrees).size).toBe(2);
      expect(ensured.path).toBe(worktrees[0]!);
      // Setup ran in each repo's own worktree.
      expect(probeLines(setupProbe).sort()).toEqual([...worktrees].sort());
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
      expect(probeLines(gateProbe)).toEqual([root]);
      const checks = (await runtime.store.listRecords()).find(
        (record) => record.step === "checks",
      )!;
      expect(checks.checks?.map((check) => check.name)).toEqual(["cwd"]);
      expect(
        checks.checks?.map(
          (check) => (check.details as { roots?: string[] } | undefined)?.roots,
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
  }, 90_000);

  it("keeps one worktree and one gate run for a one-project manifest", async () => {
    const gateProbe = makeProbe("factory-multirepo-solo-");
    const { projects, goal } = makeWorkspace({
      projects: 1,
      gates: [{ id: "cwd", command: recordCwd(gateProbe) }],
    });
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
      expect(probeLines(gateProbe)).toEqual([ensured.path]);
    } finally {
      cleanupFlowRepo(app);
      cleanupProbe(gateProbe);
    }
  }, 90_000);
});
