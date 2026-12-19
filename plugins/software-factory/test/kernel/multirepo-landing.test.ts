import { describe, expect, it } from "bun:test";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { mergeScratchRoot, taskBranchName } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  branchTips,
  cleanupProbe,
  commitOnBranch,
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
import { cleanupFlowRepo } from "./s2-helpers.js";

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
});
