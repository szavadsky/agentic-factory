import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import type { TaskMeta } from "../../src/kernel/flow-types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

const meta = (slug: string): TaskMeta => ({
  iteration: 1,
  slug,
  round: 1,
  revision: 0,
});

const contains = (repo: TmpRepo, worktree: string, file: string): boolean =>
  fs.existsSync(path.join(worktree, file)) &&
  repo.git(["status", "--porcelain"], { cwd: worktree }).stdout.trim() === "";

describe("multi-repo goal-head sync", () => {
  it.skipIf(process.platform === "win32")(
    "merges each repo's goal advance into its own task worktree and names every repo",
    async () => {
      const { projects, goal } = makeWorkspace(3, [
        { id: "green", command: "true" },
      ]);
      const [app, first] = projects as [TmpRepo, TmpRepo];
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const { ensured } = await prepareApprovedTask(
          runtime,
          projects,
          "alpha",
          true,
        );
        const branch = `factory/${goal}`;
        const wts = ensured.repos.map((repo) => repo.path);

        // The goal advances in the primary and the first sibling, not the second.
        fs.writeFileSync(path.join(runtime.paths.goalCheckout, "p.txt"), "p\n");
        await commitAll(runtime.repo, runtime.paths.goalCheckout, "advance p");
        commitOnBranch(first, branch, "s1.txt", "s1\n", "advance s1");

        const synced = await syncTaskBranch(runtime, meta("alpha"), ensured);
        expect(synced.kind).toBe("ready");
        expect(synced.repos.map((entry) => entry.repo)).toEqual(
          projects.map((repo) => path.basename(repo.dir)),
        );
        expect(synced.repos.map((entry) => entry.sync.kind)).toEqual([
          "merged",
          "merged",
          "current",
        ]);
        expect(contains(app, wts[0]!, "p.txt")).toBe(true);
        expect(contains(first, wts[1]!, "s1.txt")).toBe(true);
        expect(fs.existsSync(path.join(wts[2]!, "s1.txt"))).toBe(false);

        // Syncing again merges nothing and still lists every repo.
        const again = await syncTaskBranch(runtime, meta("alpha"), ensured);
        expect(again).toMatchObject({ kind: "ready", merged: false });
        expect(again.repos.map((entry) => entry.sync.kind)).toEqual([
          "current",
          "current",
          "current",
        ]);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "reports a sibling conflict under its repo, commits a dirty sibling and still merges the others",
    async () => {
      const { projects, goal } = makeWorkspace(3, [
        { id: "green", command: "true" },
      ]);
      const [app, first, second] = projects as [TmpRepo, TmpRepo, TmpRepo];
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const { ensured } = await prepareApprovedTask(
          runtime,
          projects,
          "beta",
          true,
        );
        const branch = `factory/${goal}`;
        const wts = ensured.repos.map((repo) => repo.path);
        const firstName = path.basename(first.dir);
        const secondName = path.basename(second.dir);

        // Sibling one conflicts: the task and the goal both write clash.txt.
        fs.writeFileSync(path.join(wts[1]!, "clash.txt"), "task\n");
        await commitAll(runtime.repos[1]!, wts[1]!, "task clash");
        commitOnBranch(first, branch, "clash.txt", "goal\n", "goal clash");
        // Sibling two is dirty: an uncommitted edit while the goal advances; the sync commits it before merging.
        fs.writeFileSync(path.join(wts[2]!, "wip.txt"), "wip\n");
        commitOnBranch(second, branch, "s2.txt", "s2\n", "advance s2");
        // The primary advances cleanly.
        fs.writeFileSync(path.join(runtime.paths.goalCheckout, "p.txt"), "p\n");
        await commitAll(runtime.repo, runtime.paths.goalCheckout, "advance p");

        const synced = await syncTaskBranch(runtime, meta("beta"), ensured);
        expect(synced.kind).toBe("conflict");
        if (synced.kind !== "conflict") return;
        expect(synced.paths).toEqual([`${firstName}/clash.txt`]);
        expect(synced.repos.map((entry) => entry.sync.kind)).toEqual([
          "merged",
          "conflict",
          "merged",
        ]);
        expect(synced.repos[1]!.repo).toBe(firstName);
        expect(synced.repos[2]!.repo).toBe(secondName);
        // The primary's merge stood; the dirty sibling's edit is committed and the goal advance merged beside it.
        expect(contains(app, wts[0]!, "p.txt")).toBe(true);
        expect(contains(second, wts[2]!, "s2.txt")).toBe(true);
        expect(contains(second, wts[2]!, "wip.txt")).toBe(true);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "flags a sibling resolution merge that dropped the goal change instead of reading it current",
    async () => {
      const { projects, goal } = makeWorkspace(3, [
        { id: "green", command: "true" },
      ]);
      const [, first] = projects as [TmpRepo, TmpRepo, TmpRepo];
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        const { ensured } = await prepareApprovedTask(
          runtime,
          projects,
          "gamma",
          true,
        );
        const branch = `factory/${goal}`;
        const wts = ensured.repos.map((repo) => repo.path);
        const firstName = path.basename(first.dir);

        // Sibling one: task and goal both write clash.txt, and the merge
        // resolution keeps the task side wholesale, dropping the goal change.
        fs.writeFileSync(path.join(wts[1]!, "clash.txt"), "task\n");
        await commitAll(runtime.repos[1]!, wts[1]!, "task clash");
        commitOnBranch(first, branch, "clash.txt", "goal\n", "goal clash");
        const merge = first.git(["merge", branch], {
          cwd: wts[1]!,
          allowFail: true,
        });
        expect(merge.code).not.toBe(0);
        fs.writeFileSync(path.join(wts[1]!, "clash.txt"), "task\n");
        first.git(["add", "clash.txt"], { cwd: wts[1]! });
        first.git(["commit", "-m", "resolve keeping task"], { cwd: wts[1]! });

        const synced = await syncTaskBranch(runtime, meta("gamma"), ensured);
        expect(synced.kind).toBe("conflict");
        if (synced.kind !== "conflict") return;
        expect(synced.paths).toEqual([`${firstName}/clash.txt`]);
        expect(synced.repos.map((entry) => entry.sync.kind)).toEqual([
          "current",
          "dropped",
          "current",
        ]);
        expect(synced.repos[1]!.repo).toBe(firstName);
      } finally {
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );
});
