import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { gitBackEndByName } from "../../src/kernel/config.js";
import { openTaskWorktree } from "../../src/kernel/flow-worktree.js";
import type { TaskState, TaskTreeContext } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  taskBranchName,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { task } from "./helpers.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  commitOnBranch,
  commitWorktree,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";

async function goalTipsOf(
  runtime: Awaited<ReturnType<typeof makeRepoSetRuntime>>,
  projects: ReturnType<typeof makeWorkspace>["projects"],
): Promise<string[]> {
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
  return goalTips;
}

async function seedPredecessor(
  runtime: Awaited<ReturnType<typeof makeRepoSetRuntime>>,
  project: ReturnType<typeof makeWorkspace>["projects"][number],
  slug: string,
): Promise<string> {
  const branch = taskBranchName(runtime, slug);
  project.git(["branch", branch, runtime.paths.integrationBranch]);
  return commitOnBranch(
    project,
    branch,
    "alpha.txt",
    "alpha\n",
    "factory: alpha work",
  );
}

describe("repo-xml task tree seam", () => {
  it.skipIf(process.platform === "win32")(
    "lists one task's tree, removes it keeping every branch, and remove is idempotent",
    async () => {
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
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "starts a continuation at the base task's branch and merges the goal head",
    async () => {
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
          expect(
            fs.readFileSync(path.join(entry.path, "goal.txt"), "utf8"),
          ).toBe("goal\n");
          expect(project.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
            project
              .git(["rev-parse", "HEAD"], { cwd: entry.path })
              .stdout.trim(),
          );
          expect(
            project.git(["rev-parse", `${betaBranch}^1`]).stdout.trim(),
          ).toBe(alphaTips[index]!);
        }
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );
});

describe("repo-xml continuation base fallback", () => {
  it.skipIf(process.platform === "win32")(
    "starts from the goal branch in every repo when the predecessor branch is missing everywhere",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const goalTips = await goalTipsOf(runtime, projects);

        const beta = await ensureTaskWorktree(
          runtime,
          task("beta", { base: "alpha" }),
        );
        expect(beta.error).toBeUndefined();
        expect(beta.repos).toHaveLength(2);
        const betaBranch = taskBranchName(runtime, "beta");
        for (const [index, project] of projects.entries()) {
          const entry = beta.repos[index]!;
          expect(entry.created).toBe(true);
          expect(entry.baseFallback).toEqual({
            predecessorBranch: taskBranchName(runtime, "alpha"),
            goalBranch: runtime.paths.integrationBranch,
          });
          expect(entry.startPoint).toBe(goalTips[index]!);
          expect(project.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
            goalTips[index]!,
          );
          expect(
            fs.readFileSync(path.join(entry.path, "goal.txt"), "utf8"),
          ).toBe("goal\n");
          expect(fs.existsSync(path.join(entry.path, "alpha.txt"))).toBe(false);
        }
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "starts the repo without the predecessor branch from the goal branch and records the fallback",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const alphaTip = await seedPredecessor(runtime, projects[0]!, "alpha");
        const goalTips = await goalTipsOf(runtime, projects);

        const beta = await ensureTaskWorktree(
          runtime,
          task("beta", { base: "alpha" }),
        );
        expect(beta.error).toBeUndefined();
        const betaBranch = taskBranchName(runtime, "beta");

        const repo0 = beta.repos[0]!;
        expect(repo0.baseFallback).toBeUndefined();
        expect(repo0.startPoint).toBe(goalTips[0]!);
        expect(
          fs.readFileSync(path.join(repo0.path, "alpha.txt"), "utf8"),
        ).toBe("alpha\n");
        expect(fs.readFileSync(path.join(repo0.path, "goal.txt"), "utf8")).toBe(
          "goal\n",
        );
        expect(
          projects[0]!.git(["rev-parse", `${betaBranch}^1`]).stdout.trim(),
        ).toBe(alphaTip);

        const repo1 = beta.repos[1]!;
        expect(repo1.baseFallback).toEqual({
          predecessorBranch: taskBranchName(runtime, "alpha"),
          goalBranch: runtime.paths.integrationBranch,
        });
        expect(repo1.startPoint).toBe(goalTips[1]!);
        expect(projects[1]!.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
          goalTips[1]!,
        );
        expect(fs.readFileSync(path.join(repo1.path, "goal.txt"), "utf8")).toBe(
          "goal\n",
        );
        expect(fs.existsSync(path.join(repo1.path, "alpha.txt"))).toBe(false);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it("checks every repo before creating any branch or tree", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "noop", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      await seedPredecessor(runtime, projects[0]!, "alpha");
      await goalTipsOf(runtime, projects);

      runtime.repoPaths[1]!.integrationBranch = "factory/missing-goal";

      const beta = await ensureTaskWorktree(
        runtime,
        task("beta", { base: "alpha" }),
      );
      const alphaBranch = taskBranchName(runtime, "alpha");
      const repo1 = runtime.repoPaths[1]!;
      expect(beta.error).toBeDefined();
      expect(beta.error).toContain(repo1.repoRoot);
      expect(beta.error).toContain(alphaBranch);
      expect(beta.error).toContain("factory/missing-goal");
      expect(beta.repos).toHaveLength(2);
      expect(beta.repos[1]!.error).toContain(repo1.repoRoot);
      expect(beta.repos[0]!.created).toBe(false);
      expect(fs.existsSync(beta.repos[0]!.path)).toBe(false);

      const betaBranch = taskBranchName(runtime, "beta");
      for (const project of projects) {
        expect(
          project.git(["rev-parse", "--verify", "--quiet", betaBranch], {
            allowFail: true,
          }).code,
        ).not.toBe(0);
      }

      await seedPredecessor(runtime, projects[1]!, "alpha");
      const betaAgain = await ensureTaskWorktree(
        runtime,
        task("beta", { base: "alpha" }),
      );
      expect(betaAgain.error).toContain(`goal branch "factory/missing-goal"`);
      expect(betaAgain.error).toContain(repo1.repoRoot);
      for (const project of projects) {
        expect(
          project.git(["rev-parse", "--verify", "--quiet", betaBranch], {
            allowFail: true,
          }).code,
        ).not.toBe(0);
      }

      const backend = gitBackEndByName("repo-xml")!;
      const ctx: TaskTreeContext = {
        repoPaths: runtime.repoPaths,
        repos: runtime.repos,
        config: runtime.configs.repo,
      };
      expect(await backend.listTaskTrees(ctx)).toEqual([]);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it.skipIf(process.platform === "win32")(
    "applies the same fallback on the plain worktree path",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const alphaTip = await seedPredecessor(runtime, projects[0]!, "alpha");
        const goalTips = await goalTipsOf(runtime, projects);
        runtime.configs.repo.gitBackEnd = "git";

        const beta = await ensureTaskWorktree(
          runtime,
          task("beta", { base: "alpha" }),
        );
        expect(beta.error).toBeUndefined();
        const betaBranch = taskBranchName(runtime, "beta");

        const repo0 = beta.repos[0]!;
        expect(
          projects[0]!.git(["rev-parse", `${betaBranch}^1`]).stdout.trim(),
        ).toBe(alphaTip);
        expect(
          fs.readFileSync(path.join(repo0.path, "alpha.txt"), "utf8"),
        ).toBe("alpha\n");

        const repo1 = beta.repos[1]!;
        expect(repo1.baseFallback).toEqual({
          predecessorBranch: taskBranchName(runtime, "alpha"),
          goalBranch: runtime.paths.integrationBranch,
        });
        expect(projects[1]!.git(["rev-parse", betaBranch]).stdout.trim()).toBe(
          goalTips[1]!,
        );
        expect(fs.existsSync(path.join(repo1.path, "alpha.txt"))).toBe(false);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "retries after a setup failure without the half-built tree",
    async () => {
      const probe = makeTmp("setup-probe-");
      const go = path.join(probe, "go");
      const { projects, goal } = makeWorkspace(
        2,
        [{ id: "noop", command: "true" }],
        [`test -f ${go} || { printf junk > junk.txt; false; }`],
      );
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const alphaTip = await seedPredecessor(runtime, projects[0]!, "alpha");
        const goalTips = await goalTipsOf(runtime, projects);
        const betaBranch = taskBranchName(runtime, "beta");
        const first = await ensureTaskWorktree(
          runtime,
          task("beta", { base: "alpha" }),
        );
        expect(first.setup?.ok).toBe(false);
        for (const entry of first.repos)
          expect(fs.existsSync(entry.path)).toBe(false);
        const tipsAfterFirst = projects.map((project) =>
          headOf(project, betaBranch),
        );
        fs.writeFileSync(go, "", "utf8");
        const second = await ensureTaskWorktree(
          runtime,
          task("beta", { base: "alpha" }),
        );
        expect(second.error).toBeUndefined();
        for (const [index, entry] of second.repos.entries()) {
          expect(fs.existsSync(path.join(entry.path, "junk.txt"))).toBe(false);
          expect(headOf(projects[index]!, betaBranch)).toBe(
            tipsAfterFirst[index]!,
          );
        }
        expect(
          fs.readFileSync(
            path.join(second.repos[0]!.path, "alpha.txt"),
            "utf8",
          ),
        ).toBe("alpha\n");
        expect(
          projects[0]!.git(["rev-parse", `${betaBranch}^1`]).stdout.trim(),
        ).toBe(alphaTip);
        expect(
          fs.existsSync(path.join(second.repos[1]!.path, "alpha.txt")),
        ).toBe(false);
        expect(second.repos[1]!.baseFallback).toEqual({
          predecessorBranch: taskBranchName(runtime, "alpha"),
          goalBranch: runtime.paths.integrationBranch,
        });
        expect(goalTips).toHaveLength(2);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "records the base fallback once at creation",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        await seedPredecessor(runtime, projects[0]!, "alpha");
        await goalTipsOf(runtime, projects);

        const betaTask = task("beta", { base: "alpha" });
        const opened = await openTaskWorktree(
          runtime,
          betaTask,
          { round: 1 } as TaskState,
          1,
        );
        expect("ensured" in opened).toBe(true);
        const fallbackRecords = (await runtime.store.listRecords()).filter(
          (record) => record.baseFallback,
        );
        expect(fallbackRecords).toHaveLength(1);
        expect(fallbackRecords[0]).toMatchObject({
          step: "setup",
          ok: true,
          slug: "beta",
          baseFallback: {
            repoRoot: runtime.repoPaths[1]!.repoRoot,
            predecessorBranch: taskBranchName(runtime, "alpha"),
            goalBranch: runtime.paths.integrationBranch,
          },
        });

        await openTaskWorktree(runtime, betaTask, { round: 1 } as TaskState, 1);
        expect(
          (await runtime.store.listRecords()).filter(
            (record) => record.baseFallback,
          ),
        ).toHaveLength(1);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );
});
