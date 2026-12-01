import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  GROVE_INSTALL_COMMAND,
  GROVE_MIN_VERSION,
  groveMeetsFloor,
  groveVersion,
  resolveGroveRepos,
} from "../../src/kernel/backends/grove.js";
import { gitBackEndByName } from "../../src/kernel/config.js";
import { mergeTask } from "../../src/kernel/integrate/merge-checks.js";
import type { TaskTreeContext } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  taskBranchName,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import {
  branchTips,
  cleanupProbe,
  commitOnBranch,
  commitWorktree,
  countCwd,
  gateLines,
  headOf,
  makeProbe,
  makeRepoSetRuntime,
  runChecksFor,
  seedApprovedReview,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

interface GroveProject {
  root: string;
  projects: TmpRepo[];
  goal: string;
}

const REPOS = ["app", "lib", "backend"] as const;

/**
 * Three checkouts on a non-default base branch (`trunk`), no origin, and the
 * committed grove layout: repo_dirs is the checkouts' shared parent, and the
 * preset names all three.
 */
function makeGroveProject(opts: {
  gates: { id: string; command: string }[];
  marker?: string;
}): GroveProject {
  const root = makeTmp("factory-grove-project-");
  const projects = REPOS.map((name) =>
    createTmpRepo({ dir: path.join(root, name) }),
  );
  for (const repo of projects) {
    if (opts.marker !== undefined) {
      repo.writeFile("project.txt", `${opts.marker}\n`);
      repo.commit("project marker");
    }
  }
  const app = projects[0]!;
  app.writeFile(
    "grove.toml",
    `repo_dirs = [".."]\n\n[presets.demo]\nrepos = [${REPOS.map((name) =>
      JSON.stringify(name),
    ).join(", ")}]\n`,
  );
  app.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "trunk",
      gitBackEnd: { name: "grove", layout: "grove.toml" },
      setup: [],
      gates: opts.gates,
    }),
  );
  app.commit("grove layout");
  for (const repo of projects) repo.createBranch("trunk");
  return { root, projects, goal: "demo" };
}

function cleanupProject(project: GroveProject): void {
  for (const repo of project.projects) cleanupFlowRepo(repo);
}

function treeContext(runtime: Awaited<ReturnType<typeof makeRepoSetRuntime>>) {
  return {
    repoPaths: runtime.repoPaths,
    repos: runtime.repos,
    config: runtime.configs.repo,
  } satisfies TaskTreeContext;
}

function probeGrove():
  | { ok: true; version: string }
  | { ok: false; reason: string } {
  const result = spawnSync("gw", ["--version"], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: "gw is not on PATH" };
  }
  const version = groveVersion(`${result.stdout}\n${result.stderr}`);
  if (version === undefined) {
    return { ok: false, reason: "gw --version printed no version" };
  }
  if (!groveMeetsFloor(version)) {
    return {
      ok: false,
      reason: `gw ${version} is older than the floor ${GROVE_MIN_VERSION}`,
    };
  }
  return { ok: true, version };
}

describe("grove layout", () => {
  it("resolves the single preset's checkouts relative to the repo root, primary first", () => {
    const root = makeTmp("factory-grove-layout-");
    const projects = REPOS.map((name) =>
      createTmpRepo({ dir: path.join(root, name) }),
    );
    const app = projects[0]!;
    try {
      app.writeFile(
        "layout.toml",
        `repo_dirs = [".."]\n\n[presets.multi]\nrepos = ["lib", "app", "backend"]\n`,
      );
      const repos = resolveGroveRepos(app.dir, "layout.toml");
      expect(repos.map((repo) => repo.name)).toEqual(["app", "lib", "backend"]);
      expect(repos.map((repo) => path.resolve(repo.root))).toEqual([
        path.join(root, "app"),
        path.join(root, "lib"),
        path.join(root, "backend"),
      ]);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it("refuses a second preset, an unknown repo and a preset without its own repo", () => {
    const root = makeTmp("factory-grove-layout-");
    const projects = REPOS.map((name) =>
      createTmpRepo({ dir: path.join(root, name) }),
    );
    const app = projects[0]!;
    try {
      const layout = (body: string) => {
        app.writeFile("layout.toml", body);
        return () => resolveGroveRepos(app.dir, "layout.toml");
      };
      expect(
        layout(
          `repo_dirs = [".."]\n[presets.a]\nrepos = ["app"]\n[presets.b]\nrepos = ["lib"]\n`,
        ),
      ).toThrow(/exactly one preset/);
      expect(
        layout(`repo_dirs = [".."]\n[presets.a]\nrepos = ["app", "missing"]\n`),
      ).toThrow(/missing/);
      expect(
        layout(`repo_dirs = [".."]\n[presets.a]\nrepos = ["lib", "backend"]\n`),
      ).toThrow(/must name the repo it is committed in/);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });
});

describe("grove backend e2e", () => {
  const gw = probeGrove();
  if (!gw.ok) {
    it.skip(`grove triple-repo e2e (install with: ${GROVE_INSTALL_COMMAND}): ${gw.reason}`, () => {});
    return;
  }

  it("starts every tree at the kernel's start point and lands a two-repo task in both", async () => {
    const probe = makeProbe("factory-grove-gates-");
    const project = makeGroveProject({
      gates: [{ id: "cwd", command: countCwd(probe) }],
    });
    try {
      const runtime = await makeRepoSetRuntime(project.projects, project.goal);
      const file = task("alpha");
      await seedApprovedReview(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      expect(ensured.combinedPath).toBe(taskWorktreesRoot(runtime, "alpha"));
      expect(fs.existsSync(ensured.combinedPath)).toBe(true);

      const branch = taskBranchName(runtime, "alpha");
      const integration = runtime.paths.integrationBranch;
      for (const [index, repo] of project.projects.entries()) {
        const entry = ensured.repos[index]!;
        const start = headOf(repo, integration);
        expect(entry.branch).toBe(branch);
        expect(fs.existsSync(entry.path)).toBe(true);
        expect(headOf(repo, branch)).toBe(start);
        expect(
          repo.git(["rev-parse", "HEAD"], { cwd: entry.path }).stdout.trim(),
        ).toBe(start);
      }

      await commitWorktree(
        runtime.repos[0]!,
        project.projects[0]!,
        ensured.repos[0]!.path,
        "alpha.txt",
        "alpha app\n",
        "factory: alpha in app",
      );
      await commitWorktree(
        runtime.repos[1]!,
        project.projects[1]!,
        ensured.repos[1]!.path,
        "alpha.txt",
        "alpha lib\n",
        "factory: alpha in lib",
      );
      const taskTips = branchTips(project.projects, branch);

      await runChecksFor(runtime, file, ensured.path);
      expect(gateLines(probe)).toContain(ensured.combinedPath);

      const goalBefore = project.projects.map((repo) =>
        headOf(repo, integration),
      );
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));

      const [app, lib, backend] = project.projects as [
        TmpRepo,
        TmpRepo,
        TmpRepo,
      ];
      expect(headOf(app, integration)).not.toBe(goalBefore[0]!);
      expect(headOf(lib, integration)).not.toBe(goalBefore[1]!);
      expect(headOf(backend, integration)).toBe(goalBefore[2]!);
      expect(app.git(["show", `${integration}:alpha.txt`]).stdout).toBe(
        "alpha app",
      );
      expect(lib.git(["show", `${integration}:alpha.txt`]).stdout).toBe(
        "alpha lib",
      );
      expect(branchTips(project.projects, branch)).toEqual(taskTips);
    } finally {
      cleanupProject(project);
      cleanupProbe(probe);
    }
  }, 180_000);

  it("lands nothing on a red merge gate and leaves every ref where it was", async () => {
    const marker = path.join(makeTmp("factory-grove-red-"), "green");
    const project = makeGroveProject({
      gates: [{ id: "green", command: `test -f '${marker}'` }],
    });
    try {
      const runtime = await makeRepoSetRuntime(project.projects, project.goal);
      const file = task("red");
      await seedApprovedReview(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      await commitWorktree(
        runtime.repos[0]!,
        project.projects[0]!,
        ensured.repos[0]!.path,
        "red.txt",
        "red app\n",
        "factory: red in app",
      );
      await commitWorktree(
        runtime.repos[1]!,
        project.projects[1]!,
        ensured.repos[1]!.path,
        "red.txt",
        "red lib\n",
        "factory: red in lib",
      );
      fs.writeFileSync(marker, "green\n");
      await runChecksFor(runtime, file, ensured.path);

      // A new task commit moves the merged tree past the green checked tree,
      // and the gate is red now: the merge gate must refuse the landing.
      fs.rmSync(marker);
      await commitWorktree(
        runtime.repos[0]!,
        project.projects[0]!,
        ensured.repos[0]!.path,
        "after-checks.txt",
        "after\n",
        "factory: after checks",
      );

      const integration = runtime.paths.integrationBranch;
      const before = project.projects.map((repo) => headOf(repo, integration));
      const branch = taskBranchName(runtime, "red");
      const taskTips = branchTips(project.projects, branch);
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "red"));

      for (const [index, repo] of project.projects.entries()) {
        expect(headOf(repo, integration)).toBe(before[index]!);
      }
      expect(branchTips(project.projects, branch)).toEqual(taskTips);
      const red = (await runtime.store.listRecords()).find(
        (record) => record.slug === "red" && record.step === "merge",
      );
      expect(red?.ok).toBe(false);
      expect(red?.cause?.kind).toBe("gates");
    } finally {
      cleanupProject(project);
    }
  }, 180_000);

  it("removes a tree twice, keeps its branches, and cuts a continuation from the removed branch", async () => {
    const project = makeGroveProject({
      gates: [{ id: "ok", command: "true" }],
    });
    try {
      const runtime = await makeRepoSetRuntime(project.projects, project.goal);
      const alpha = await ensureTaskWorktree(runtime, task("alpha"));
      expect(alpha.error).toBeUndefined();
      const alphaBranch = taskBranchName(runtime, "alpha");
      for (const [index, repo] of project.projects.entries()) {
        await commitWorktree(
          runtime.repos[index]!,
          repo,
          alpha.repos[index]!.path,
          `alpha-${index}.txt`,
          `alpha in ${index}\n`,
          `factory: alpha in ${index}`,
        );
      }
      const alphaTips = branchTips(project.projects, alphaBranch);

      const backend = gitBackEndByName("grove")!;
      const ctx = treeContext(runtime);
      expect(await backend.listTaskTrees(ctx)).toHaveLength(1);
      await backend.removeTaskTree(ctx, { slug: "alpha" });
      for (const [index, repo] of project.projects.entries()) {
        expect(fs.existsSync(alpha.repos[index]!.path)).toBe(false);
        expect(repo.git(["rev-parse", alphaBranch]).stdout.trim()).toBe(
          alphaTips[index]!,
        );
      }
      await backend.removeTaskTree(ctx, { slug: "alpha" });
      expect(await backend.listTaskTrees(ctx)).toEqual([]);

      const integration = runtime.paths.integrationBranch;
      for (const [index, repo] of project.projects.entries()) {
        if (index === 0) {
          await commitWorktree(
            runtime.repos[index]!,
            repo,
            runtime.paths.goalCheckout,
            "goal.txt",
            "goal\n",
            "factory: goal head",
          );
        } else {
          commitOnBranch(
            repo,
            integration,
            "goal.txt",
            "goal\n",
            "factory: goal head",
          );
        }
      }

      const beta = await ensureTaskWorktree(
        runtime,
        task("beta", { base: "alpha" }),
      );
      expect(beta.error).toBeUndefined();
      const betaBranch = taskBranchName(runtime, "beta");
      for (const [index, repo] of project.projects.entries()) {
        expect(fs.existsSync(beta.repos[index]!.path)).toBe(true);
        expect(
          fs.readFileSync(
            path.join(beta.repos[index]!.path, `alpha-${index}.txt`),
            "utf8",
          ),
        ).toBe(`alpha in ${index}\n`);
        expect(repo.git(["rev-parse", `${betaBranch}^1`]).stdout.trim()).toBe(
          alphaTips[index]!,
        );
        expect(repo.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
          repo
            .git(["rev-parse", "HEAD"], {
              cwd: beta.repos[index]!.path,
            })
            .stdout.trim(),
        );
      }
    } finally {
      cleanupProject(project);
    }
  }, 180_000);

  it("clears a stale workspace record whose directory is gone", async () => {
    const project = makeGroveProject({
      gates: [{ id: "ok", command: "true" }],
    });
    try {
      const runtime = await makeRepoSetRuntime(project.projects, project.goal);
      const alpha = await ensureTaskWorktree(runtime, task("alpha"));
      expect(alpha.error).toBeUndefined();
      const alphaBranch = taskBranchName(runtime, "alpha");
      for (const [index, repo] of project.projects.entries()) {
        await commitWorktree(
          runtime.repos[index]!,
          repo,
          alpha.repos[index]!.path,
          `stale-${index}.txt`,
          `stale in ${index}\n`,
          `factory: stale in ${index}`,
        );
      }
      const alphaTips = branchTips(project.projects, alphaBranch);
      fs.rmSync(alpha.combinedPath, { recursive: true });

      const backend = gitBackEndByName("grove")!;
      const ctx = treeContext(runtime);
      expect(await backend.listTaskTrees(ctx)).toHaveLength(1);
      await backend.removeTaskTree(ctx, { slug: "alpha" });
      expect(await backend.listTaskTrees(ctx)).toEqual([]);
      expect(fs.existsSync(alpha.combinedPath)).toBe(false);
      for (const [index, repo] of project.projects.entries()) {
        expect(repo.git(["rev-parse", alphaBranch]).stdout.trim()).toBe(
          alphaTips[index]!,
        );
      }
    } finally {
      cleanupProject(project);
    }
  }, 180_000);

  it("cuts two projects' same-named backend checkouts from their own trees", async () => {
    const first = makeGroveProject({
      gates: [{ id: "ok", command: "true" }],
      marker: "project-a",
    });
    const second = makeGroveProject({
      gates: [{ id: "ok", command: "true" }],
      marker: "project-b",
    });
    try {
      const a = await makeRepoSetRuntime(first.projects, first.goal);
      const b = await makeRepoSetRuntime(second.projects, second.goal);
      const treeA = await ensureTaskWorktree(a, task("iso"));
      const treeB = await ensureTaskWorktree(b, task("iso"));
      expect(treeA.error).toBeUndefined();
      expect(treeB.error).toBeUndefined();

      const backendOf = (
        tree: typeof treeA,
        project: GroveProject,
      ): { repo: TmpRepo; path: string } => {
        const index = project.projects.findIndex(
          (repo) => path.basename(repo.dir) === "backend",
        );
        return {
          repo: project.projects[index]!,
          path: tree.repos[index]!.path,
        };
      };
      const backendA = backendOf(treeA, first);
      const backendB = backendOf(treeB, second);
      expect(backendA.repo.dir).toBe(path.join(first.root, "backend"));
      expect(backendB.repo.dir).toBe(path.join(second.root, "backend"));
      expect(backendA.path).not.toBe(backendB.path);
      expect(backendA.path.startsWith(`${first.root}${path.sep}`)).toBe(true);
      expect(backendB.path.startsWith(`${second.root}${path.sep}`)).toBe(true);
      expect(
        fs.readFileSync(path.join(backendA.path, "project.txt"), "utf8"),
      ).toBe("project-a\n");
      expect(
        fs.readFileSync(path.join(backendB.path, "project.txt"), "utf8"),
      ).toBe("project-b\n");
    } finally {
      cleanupProject(first);
      cleanupProject(second);
    }
  }, 180_000);
});
