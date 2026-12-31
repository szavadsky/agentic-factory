/** Detached scratch worktrees for a recorded cut tree that is no longer checked out. */

import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../core/fs-retry.js";
import { git } from "../core/git/exec.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "./types.js";
import {
  addWorktree,
  cutScratchPath,
  cutScratchRoot,
  removeWorktree,
  repoFor,
} from "./worktree.js";

function cutRepoPaths(runtime: KernelRuntime): readonly GoalPaths[] {
  return runtime.repoPaths && runtime.repoPaths.length > 0
    ? runtime.repoPaths
    : [runtime.paths];
}

type CutScratch = {
  root: string;
  dirs: string[];
  repos: { paths: GoalPaths; dir: string }[];
};

export async function removeCutScratch(
  runtime: KernelRuntime,
  root: string,
  repos: readonly { paths: GoalPaths; dir: string }[],
): Promise<void> {
  for (const entry of repos) {
    await removeWorktree(
      repoFor(runtime, entry.paths),
      entry.paths.repoRoot,
      entry.dir,
    );
  }
  removeTreeSync(root);
}

/**
 * Checks out the recorded per-repo tree tuple in detached scratch worktrees,
 * one per repo. A temporary commit carries the tree so each worktree opens
 * clean with that exact content even after the task branch moved past it.
 */
export async function materializeCutTree(
  runtime: KernelRuntime,
  task: TaskFile,
  treeTuple: string,
): Promise<CutScratch> {
  const repoPaths = cutRepoPaths(runtime);
  const trees = treeTuple.split(":");
  if (trees.length !== repoPaths.length) {
    throw new Error(
      `recorded cut tree ${treeTuple} names ${trees.length} repo(s), expected ${repoPaths.length}`,
    );
  }
  const base = cutScratchRoot(runtime);
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, `${task.slug}-`));
  const created: { paths: GoalPaths; dir: string }[] = [];
  try {
    for (const [index, paths] of repoPaths.entries()) {
      const tree = trees[index]!;
      const commit = (
        await git(paths.repoRoot, [
          "commit-tree",
          tree,
          "-m",
          `factory cut recheck ${tree}`,
        ])
      ).stdout.trim();
      const dir = cutScratchPath(runtime, paths, root);
      if (dir === root) removeTreeSync(root);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const repo = repoFor(runtime, paths);
      await repo.writeLock.runExclusive(() =>
        addWorktree(paths.repoRoot, dir, { detach: commit }, { quiet: true }),
      );
      created.push({ paths, dir });
    }
  } catch (err) {
    await removeCutScratch(runtime, root, created);
    throw err;
  }
  return {
    root,
    dirs: created.map((entry) => entry.dir),
    repos: created,
  };
}
