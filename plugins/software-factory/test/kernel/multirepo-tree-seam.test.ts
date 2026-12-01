import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { gitBackEndByName } from "../../src/kernel/config.js";
import type { TaskTreeContext } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  taskBranchName,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { task } from "./helpers.js";
import {
  commitOnBranch,
  commitWorktree,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";

describe("repo-xml task tree seam", () => {
  it("lists one task's tree, removes it keeping every branch, and remove is idempotent", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "noop", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const file = task("seam");
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();

      const backend = gitBackEndByName("repo-xml")!;
      const ctx: TaskTreeContext = {
        repoPaths: runtime.repoPaths,
        repos: runtime.repos,
        config: runtime.configs.repo,
      };
      const listed = await backend.listTaskTrees(ctx);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.slug).toBe("seam");
      expect(listed[0]!.root).toBe(taskWorktreesRoot(runtime, "seam"));
      expect(listed[0]!.repos.map((repo) => repo.path).sort()).toEqual(
        ensured.repos.map((repo) => repo.path).sort(),
      );

      const branch = taskBranchName(runtime, "seam");
      const tips = projects.map((repo) =>
        repo.git(["rev-parse", branch]).stdout.trim(),
      );

      await backend.removeTaskTree(ctx, { slug: "seam" });
      for (const repo of listed[0]!.repos) {
        expect(fs.existsSync(repo.path)).toBe(false);
      }
      for (const [index, repo] of projects.entries()) {
        expect(
          repo.git(["rev-parse", "--verify", "--quiet", branch], {
            allowFail: true,
          }).code,
        ).toBe(0);
        expect(repo.git(["rev-parse", branch]).stdout.trim()).toBe(
          tips[index]!,
        );
      }

      await backend.removeTaskTree(ctx, { slug: "seam" });
      expect(await backend.listTaskTrees(ctx)).toEqual([]);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("starts a continuation at the base task's branch and merges the goal head", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "noop", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const alpha = await ensureTaskWorktree(runtime, task("alpha"));
      expect(alpha.error).toBeUndefined();
      for (const [index, project] of projects.entries()) {
        await commitWorktree(
          runtime.repos[index]!,
          project,
          alpha.repos[index]!.path,
          "alpha.txt",
          "alpha\n",
          "factory: alpha work",
        );
      }
      const alphaTips = projects.map((project) =>
        headOf(project, taskBranchName(runtime, "alpha")),
      );
      const goalTips: string[] = [];
      for (const [index, project] of projects.entries()) {
        if (index === 0) {
          await commitWorktree(
            runtime.repos[index]!,
            project,
            runtime.paths.goalCheckout,
            "goal.txt",
            "goal\n",
            "factory: goal head",
          );
          goalTips.push(headOf(project, runtime.paths.integrationBranch));
        } else {
          goalTips.push(
            commitOnBranch(
              project,
              runtime.paths.integrationBranch,
              "goal.txt",
              "goal\n",
              "factory: goal head",
            ),
          );
        }
      }

      const beta = await ensureTaskWorktree(
        runtime,
        task("beta", { base: "alpha" }),
      );
      expect(beta.error).toBeUndefined();
      const betaBranch = taskBranchName(runtime, "beta");
      for (const [index, project] of projects.entries()) {
        const entry = beta.repos[index]!;
        expect(entry.created).toBe(true);
        expect(entry.startPoint).toBe(goalTips[index]!);
        expect(
          fs.readFileSync(path.join(entry.path, "alpha.txt"), "utf8"),
        ).toBe("alpha\n");
        expect(fs.readFileSync(path.join(entry.path, "goal.txt"), "utf8")).toBe(
          "goal\n",
        );
        expect(project.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
          project.git(["rev-parse", "HEAD"], { cwd: entry.path }).stdout.trim(),
        );
        expect(
          project.git(["rev-parse", `${betaBranch}^1`]).stdout.trim(),
        ).toBe(alphaTips[index]!);
      }
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("leaves a repo without a tree when its base task's branch is missing", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "noop", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const orphan = await ensureTaskWorktree(
        runtime,
        task("orphan", { base: "absent" }),
      );
      const missing = `branch "${taskBranchName(runtime, "absent")}" does not exist`;
      expect(orphan.error).toBe(missing);
      expect(orphan.repos).toHaveLength(2);
      for (const entry of orphan.repos) {
        expect(entry.error).toBe(missing);
        expect(fs.existsSync(entry.path)).toBe(false);
      }

      const backend = gitBackEndByName("repo-xml")!;
      const ctx: TaskTreeContext = {
        repoPaths: runtime.repoPaths,
        repos: runtime.repos,
        config: runtime.configs.repo,
      };
      expect(await backend.listTaskTrees(ctx)).toEqual([]);
      for (const project of projects) {
        expect(
          project.git(
            [
              "rev-parse",
              "--verify",
              "--quiet",
              taskBranchName(runtime, "orphan"),
            ],
            { allowFail: true },
          ).code,
        ).not.toBe(0);
      }
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
