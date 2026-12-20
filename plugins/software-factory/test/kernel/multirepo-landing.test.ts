import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { mergeScratchRoot, taskBranchName } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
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
  makeWorkspace,
  prepareApprovedTask,
  runChecksFor,
  taskStateOf,
  treeOf,
} from "./multirepo-landing-helpers.js";
import { landIntegrationChange } from "./merge-conflict-steward-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";

describe("multi-repo landing", () => {
  it.skipIf(process.platform === "win32")(
    "advances every changed repo with one combined gate run and a journaled ref move each",
    async () => {
      const probe = makeProbe("factory-multirepo-landing-");
      const { projects, goal } = makeWorkspace(2, [
        { id: "cwd", command: countCwd(probe) },
      ]);
      const [app, sibling] = projects as [TmpRepo, TmpRepo];
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const branch = runtime.paths.integrationBranch;
        const { file, ensured } = await prepareApprovedTask(
          runtime,
          projects,
          "alpha",
          true,
        );
        await runChecksFor(runtime, file, ensured.path);
        expect(gateLines(probe)).toHaveLength(1);

        // A concurrent sibling landing after the task checked itself invalidates
        // the checked tuple: merge gates must run once on the combined scratches.
        const concurrent = commitOnBranch(
          sibling,
          branch,
          "concurrent.txt",
          "concurrent\n",
          "sibling concurrent landing",
        );
        const expectedFrom = [headOf(app, branch), concurrent];
        const tips = branchTips(projects, taskBranchName(runtime, "alpha"));

        await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));

        expect(gateLines(probe)).toEqual([
          ensured.combinedPath,
          mergeScratchRoot(runtime, 0),
        ]);
        for (const [index, repo] of projects.entries()) {
          expect(headOf(repo, branch)).not.toBe(expectedFrom[index]);
          expect(
            repo.git(["log", "-1", "--format=%s", branch]).stdout.trim(),
          ).toBe("factory: merge alpha");
        }
        expect(branchTips(projects, taskBranchName(runtime, "alpha"))).toEqual(
          tips,
        );

        const merge = (await runtime.store.listRecords()).find(
          (record) =>
            record.slug === "alpha" &&
            record.step === "merge" &&
            record.ok === true,
        )!;
        expect(merge.refMoves).toHaveLength(2);
        expect(merge.refMoves?.map((move) => move.from)).toEqual(expectedFrom);
        for (const [index, move] of (merge.refMoves ?? []).entries()) {
          expect(move.repoRoot).toBe(projects[index]!.dir);
          expect(move.ref).toBe(`refs/heads/${branch}`);
          expect(move.to).toBe(headOf(projects[index]!, branch));
        }
        const checked = (await runtime.store.listRecords()).find(
          (record) => record.slug === "alpha" && record.step === "checks",
        )!;
        expect(checked.tree).toBe(
          `${treeOf(app, taskBranchName(runtime, "alpha"))}:${treeOf(sibling, taskBranchName(runtime, "alpha"))}`,
        );
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
        cleanupProbe(probe);
      }
    },
    90_000,
  );

  it("never touches a repo whose tree did not change", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "solo",
        false,
      );
      // An empty commit still counts as "ahead"; the empty squash must skip it.
      sibling.git(["commit", "--allow-empty", "-m", "empty"], {
        cwd: ensured.repos[1]!.path,
      });
      await runChecksFor(runtime, file, ensured.path);
      const appHead = headOf(app, branch);
      const siblingHead = headOf(sibling, branch);
      const tips = branchTips(projects, taskBranchName(runtime, "solo"));

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "solo"));

      expect(headOf(app, branch)).not.toBe(appHead);
      expect(headOf(sibling, branch)).toBe(siblingHead);
      expect(branchTips(projects, taskBranchName(runtime, "solo"))).toEqual(
        tips,
      );
      const merge = (await runtime.store.listRecords()).find(
        (record) =>
          record.slug === "solo" &&
          record.step === "merge" &&
          record.ok === true,
      )!;
      expect(merge.refMoves).toHaveLength(1);
      expect(merge.refMoves?.[0]?.repoRoot).toBe(app.dir);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("zero-ahead task finishes and unblocks its dependent", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "parent",
        true,
      );
      // Rewind every task worktree onto the integration tip: the task is
      // zero-ahead in every repo, so there is nothing to squash or land.
      for (const [index, repo] of projects.entries()) {
        repo.git(["reset", "--hard", branch], {
          cwd: ensured.repos[index]!.path,
        });
      }
      await runChecksFor(runtime, file, ensured.path);
      const headsBefore = projects.map((repo) => headOf(repo, branch));
      const tips = branchTips(projects, taskBranchName(runtime, "parent"));

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "parent"));

      expect(projects.map((repo) => headOf(repo, branch))).toEqual(headsBefore);
      expect(branchTips(projects, taskBranchName(runtime, "parent"))).toEqual(
        tips,
      );
      await runtime.store.writeTask(task("dependent", { deps: ["parent"] }));
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) =>
            record.slug === "parent" &&
            record.step === "finish" &&
            record.ok === true,
        ),
      ).toBe(true);
      expect(
        records.some(
          (record) => record.slug === "parent" && record.step === "merge",
        ),
      ).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.parent!.status).toBe("finished");
      expect(state.tasks.dependent!.phase).toBe("implement");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("empty-squash task finishes without advancing any repo", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "empty-squash",
        true,
      );
      // Cancelling the task changes makes its combined tree identical to the
      // integration tree, so the squash would be empty in every repo.
      for (const [index, repo] of projects.entries()) {
        repo.git(["reset", "--hard", branch], {
          cwd: ensured.repos[index]!.path,
        });
        repo.git(["commit", "--allow-empty", "-m", "empty"], {
          cwd: ensured.repos[index]!.path,
        });
      }
      await runChecksFor(runtime, file, ensured.path);
      const headsBefore = projects.map((repo) => headOf(repo, branch));
      const tips = branchTips(
        projects,
        taskBranchName(runtime, "empty-squash"),
      );

      await mergeTask(
        runtime,
        file,
        1,
        await taskStateOf(runtime, "empty-squash"),
      );

      expect(projects.map((repo) => headOf(repo, branch))).toEqual(headsBefore);
      expect(
        branchTips(projects, taskBranchName(runtime, "empty-squash")),
      ).toEqual(tips);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) =>
            record.slug === "empty-squash" &&
            record.step === "finish" &&
            record.ok === true,
        ),
      ).toBe(true);
      expect(
        records.some(
          (record) => record.slug === "empty-squash" && record.step === "merge",
        ),
      ).toBe(false);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("partial zero-ahead repo is skipped while the changed repo lands", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "partial",
        false,
      );
      await runChecksFor(runtime, file, ensured.path);
      const appHead = headOf(app, branch);
      const siblingHead = headOf(sibling, branch);
      const tips = branchTips(projects, taskBranchName(runtime, "partial"));

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "partial"));

      expect(headOf(app, branch)).not.toBe(appHead);
      expect(headOf(sibling, branch)).toBe(siblingHead);
      expect(branchTips(projects, taskBranchName(runtime, "partial"))).toEqual(
        tips,
      );
      const merge = (await runtime.store.listRecords()).find(
        (record) =>
          record.slug === "partial" &&
          record.step === "merge" &&
          record.ok === true,
      )!;
      expect(merge.refMoves).toHaveLength(1);
      expect(merge.refMoves?.[0]?.repoRoot).toBe(app.dir);
      expect(merge.refMoves?.[0]?.from).toBe(appHead);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("missing task branch routes to the decider", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "orphan",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);

      // Remove sibling's task worktree and branch entirely: the checked
      // tuple can no longer be reconstructed from the branch tips.
      sibling.git(["worktree", "remove", "--force", ensured.repos[1]!.path], {
        cwd: sibling.dir,
      });
      sibling.git(["branch", "-D", taskBranchName(runtime, "orphan")], {
        cwd: sibling.dir,
      });

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "orphan"));
      const records = await runtime.store.listRecords();
      const merge = records.find(
        (record) =>
          record.slug === "orphan" &&
          record.step === "merge" &&
          record.ok === false,
      );
      expect(merge).toBeDefined();
      expect(merge!.cause?.kind).toBe("merge-failed");
      expect(merge!.cause?.detail).toContain("does not exist");
      const state = await taskStateOf(runtime, "orphan");
      expect(state.phase).toBe("decide");
      expect(state.park).toBeUndefined();
      expect(state.pendingSignal?.kind).toBe("merge-failed");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});

describe("squash failure classification", () => {
  it("classifies a squash conflict with unmerged paths as conflict and proposes resolve", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: "true" }],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        [repo],
        "clash",
        true,
      );
      await commitWorktree(
        runtime.repo,
        repo,
        ensured.repos[0]!.path,
        "conflict.txt",
        "task\n",
        "task conflict",
      );
      await runChecksFor(runtime, file, ensured.path);
      landIntegrationChange(repo, checkout);

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "clash"));
      const records = await runtime.store.listRecords();
      const merge = records.find(
        (record) =>
          record.slug === "clash" &&
          record.step === "merge" &&
          record.ok === false,
      )!;
      expect(merge).toBeDefined();
      expect(merge.cause?.kind).toBe("conflict");
      expect(merge.cause?.detail).toContain("conflict.txt");
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.clash!.phase).toBe("resolve");
      expect(
        next(state, runtime.limits, new Set()).some(
          (action) =>
            action.kind === "step" &&
            action.slug === "clash" &&
            action.step === "resolve",
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("classifies a failed squash without unmerged paths as merge-failed and never dispatches resolve", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: "true" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        [repo],
        "orphan",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);

      // A root commit with no shared history makes `git merge --squash` fail
      // without touching the index, so no unmerged path exists.
      const branch = taskBranchName(runtime, "orphan");
      const head = headOf(repo, branch);
      const root = repo
        .git(["commit-tree", treeOf(repo, head), "-m", "unrelated root"])
        .stdout.trim();
      repo.git(["update-ref", `refs/heads/${branch}`, root]);

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "orphan"));
      const records = await runtime.store.listRecords();
      const merge = records.find(
        (record) =>
          record.slug === "orphan" &&
          record.step === "merge" &&
          record.ok === false,
      )!;
      expect(merge).toBeDefined();
      expect(merge.cause?.kind).toBe("merge-failed");
      expect(merge.cause?.detail).toContain(
        "refusing to merge unrelated histories",
      );
      expect(
        records.some(
          (record) => record.slug === "orphan" && record.step === "resolve",
        ),
      ).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.orphan!.phase).toBe("decide");
      expect(state.tasks.orphan!.pendingSignal?.kind).toBe("merge-failed");
      expect(
        next(state, runtime.limits, new Set()).some(
          (action) =>
            action.kind === "step" &&
            action.slug === "orphan" &&
            action.step === "resolve",
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});
