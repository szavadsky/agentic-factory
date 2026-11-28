import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { Repo } from "../../src/core/git/repo.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  formatBaseGates,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import {
  configFilePaths,
  loadConfigs,
  resolveGoalRepos,
  toLimits,
} from "../../src/kernel/config.js";
import { repositoryId } from "../../src/kernel/config/paths.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { nonModelFindings } from "../../src/kernel/preflight/non-model.js";
import { preflight } from "../../src/kernel/preflight.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
  repoTaskWorktreePath,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, setupFlowRepo } from "./s2-helpers.js";

interface Workspace {
  projects: TmpRepo[];
  goal: string;
}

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
}): Workspace {
  const { repo: app, goal } = setupFlowRepo({
    goal: "multi",
    gates: opts.gates,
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
      setup: [],
      gates: opts.gates,
    }),
  );
  app.commit("repo manifest");
  return { projects, goal };
}

async function makeRepoSetRuntime(
  app: TmpRepo,
  goal: string,
  harnesses: Record<string, FakeHarness> = {},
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
    harnesses: new Map(Object.entries(harnesses)),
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

function cleanupWorkspace(workspace: Workspace): void {
  for (const repo of workspace.projects) cleanupFlowRepo(repo);
}

/** One commit on `branch` without touching the repo's main checkout. */
function advanceBranch(repo: TmpRepo, branch: string, file: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goal-branch-"));
  try {
    repo.git(["worktree", "add", dir, branch]);
    fs.writeFileSync(path.join(dir, file), "goal advance\n");
    repo.git(["add", "-A"], { cwd: dir });
    repo.git(["commit", "-m", `advance ${branch}`], { cwd: dir });
    repo.git(["worktree", "remove", "--force", dir]);
    return repo.git(["rev-parse", branch]).stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("multi-repo prompts", () => {
  it("names both repo worktrees in the implementer prompt", async () => {
    const workspace = makeWorkspace({
      projects: 2,
      gates: [{ id: "readme", command: "test -f README.md" }],
    });
    try {
      const runtime = await makeRepoSetRuntime(
        workspace.projects[0]!,
        workspace.goal,
      );
      const file = task("alpha");
      const worktrees = runtime.repoPaths.map((paths) =>
        repoTaskWorktreePath(runtime, file.slug, paths),
      );
      const flow = runtime.configs.process.flows[file.flow]!;
      const vars = promptVars(
        runtime,
        file,
        worktrees[0]!,
        [],
        1,
        flow,
        undefined,
        "implement",
      );
      for (const worktree of worktrees)
        expect(vars.worktrees?.split(worktree)).toHaveLength(2);

      const rendered = runtime.prompts.render("implementer", {
        ...vars,
        outcome_path: path.join(worktrees[0]!, "outcome.yaml"),
      });
      for (const [index, worktree] of worktrees.entries()) {
        expect(vars.worktrees).toContain(worktree);
        expect(rendered).toContain(worktree);
        expect(vars.worktrees).toContain(
          repositoryId(runtime.repoPaths[index]!.repoRoot),
        );
      }
      expect(rendered).toContain("the listed worktrees");

      const block = /- repo worktrees[^\n]*/.exec(rendered)?.[0];
      expect(block).toBeDefined();
      const repoIds = runtime.repoPaths.map((paths) =>
        repositoryId(paths.repoRoot),
      );
      const normalized = block!
        .replaceAll(worktrees[0]!, "<worktree:manifest>")
        .replaceAll(worktrees[1]!, "<worktree:sibling>")
        .replaceAll(repoIds[0]!, "<repo:manifest>")
        .replaceAll(repoIds[1]!, "<repo:sibling>");
      expect(normalized).toMatchSnapshot("two-repo implementer worktrees");
    } finally {
      cleanupWorkspace(workspace);
    }
  }, 60_000);
});

describe("multi-repo containment", () => {
  it("allows every repo's worktree and refuses a combined-parent write or a branch switch", async () => {
    const workspace = makeWorkspace({
      projects: 2,
      gates: [{ id: "readme", command: "test -f README.md" }],
    });
    try {
      const runtime = await makeRepoSetRuntime(
        workspace.projects[0]!,
        workspace.goal,
      );
      for (const repo of workspace.projects)
        repo.createBranch(runtime.paths.integrationBranch);
      const file = task("alpha");
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      const combined = taskWorktreesRoot(runtime, file.slug);
      expect(ensured.combinedPath).toBe(combined);
      expect(ensured.repos).toHaveLength(2);

      const siblingPaths = runtime.repoPaths[1]!;
      workspace.projects[1]!.git([
        "worktree",
        "add",
        siblingPaths.goalCheckout,
        runtime.paths.integrationBranch,
      ]);

      const snapshot = await containmentSnapshot(runtime, ensured.path);
      expect(snapshot.worktrees).toHaveLength(2);
      expect(snapshot.checkouts?.map((entry) => entry.path)).toContain(
        siblingPaths.goalCheckout,
      );

      const sibling = ensured.repos[1]!.path;
      fs.writeFileSync(path.join(sibling, "sibling.txt"), "task work\n");
      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();

      const checkoutStray = path.join(siblingPaths.goalCheckout, "stray.txt");
      fs.writeFileSync(checkoutStray, "outside\n");
      const checkout = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(checkout).toContain(siblingPaths.goalCheckout);
      expect(checkout).toContain("files changed outside the worktree");
      fs.rmSync(checkoutStray);

      const stray = path.join(combined, "stray.txt");
      fs.writeFileSync(stray, "outside\n");
      const outside = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(outside).toContain("outside the repo worktrees");
      expect(outside).toContain("stray.txt");
      fs.rmSync(stray);

      const strayDir = path.join(combined, "stray-dir");
      fs.mkdirSync(strayDir);
      const directory = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(directory).toContain("stray-dir");
      fs.rmdirSync(strayDir);

      workspace.projects[1]!.git(["checkout", "-b", "rogue"], { cwd: sibling });
      const branch = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(branch).toContain(
        'not the task branch "factory-task/multi/alpha"',
      );
      expect(branch).toContain(sibling);
    } finally {
      cleanupWorkspace(workspace);
    }
  }, 60_000);
});

describe("multi-repo pre-flight and base gates", () => {
  it("runs the base gate once per repo against that repo's goal branch", async () => {
    const workspace = makeWorkspace({
      projects: 2,
      gates: [{ id: "green", command: "test -f green.txt" }],
    });
    const app = workspace.projects[0]!;
    try {
      app.writeFile("green.txt", "green\n");
      app.commit("green on base");
      const harness = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
      });
      const runtime = await makeRepoSetRuntime(app, workspace.goal, {
        fake: harness,
      });
      for (const repo of workspace.projects)
        repo.createBranch(runtime.paths.integrationBranch);
      const goalHeads = workspace.projects.map((repo) =>
        advanceBranch(repo, runtime.paths.integrationBranch, "later.txt"),
      );
      const checked = await preflight({
        configs: runtime.configs,
        paths: runtime.paths,
        repoPaths: runtime.repoPaths,
        store: runtime.store,
        harnesses: runtime.harnesses,
      });
      expect(checked.base?.ok).toBe(true);
      expect(checked.bases).toHaveLength(2);
      expect(checked.bases!.map((base) => base.ok)).toEqual([true, false]);
      expect(checked.bases!.map((base) => base.repo)).toEqual(
        runtime.repoPaths.map((paths) => repositoryId(paths.repoRoot)),
      );

      const records = await runtime.store.listRecords();
      const baselines = records.filter((record) => record.step === "baseline");
      expect(baselines.map((record) => record.repo)).toEqual(
        runtime.repoPaths.map((paths) => repositoryId(paths.repoRoot)),
      );
      expect(baselines.map((record) => record.base)).toEqual(goalHeads);
      const base = recordedBaseGates(records)!;
      expect(base.repos).toHaveLength(2);
      expect(formatBaseGates(base)).toContain(
        `${repositoryId(runtime.repoPaths[1]!.repoRoot)}: base`,
      );
      expect(formatBaseGates(base)).toContain("was red before any task");

      const file = task("alpha");
      const flow = runtime.configs.process.flows[file.flow]!;
      const vars = promptVars(
        runtime,
        file,
        repoTaskWorktreePath(runtime, file.slug, runtime.repoPaths[0]!),
        records,
        1,
        flow,
        undefined,
        "implement",
      );
      expect(vars.base_gates).toBe(formatBaseGates(base));
    } finally {
      cleanupWorkspace(workspace);
    }
  }, 60_000);

  it("checks every repo's scratch roots in pre-flight", async () => {
    const workspace = makeWorkspace({
      projects: 2,
      gates: [{ id: "readme", command: "test -f README.md" }],
    });
    const app = workspace.projects[0]!;
    const sibling = workspace.projects[1]!;
    try {
      // Resolved against each repo, this lands inside one repo and outside the
      // other: only a per-repo root check can name the offender.
      fs.appendFileSync(
        path.join(app.dir, ".factory", "run.yaml"),
        `worktreeRoot: ../${path.basename(sibling.dir)}/.wt\n`,
        "utf8",
      );
      const runtime = await makeRepoSetRuntime(app, workspace.goal);
      const checked = await nonModelFindings({
        configs: runtime.configs,
        files: configFilePaths(app.dir),
        roots: runtime.paths,
        repoRoots: runtime.repoPaths.slice(1),
        store: runtime.store,
      });
      expect(checked.findings).toContainEqual(
        expect.objectContaining({
          key: "worktreeRoot",
          message: expect.stringContaining(path.basename(sibling.dir)),
        }),
      );
    } finally {
      cleanupWorkspace(workspace);
    }
  }, 60_000);
});
