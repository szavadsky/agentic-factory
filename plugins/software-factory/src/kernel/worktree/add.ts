/**
 * The one worktree-add site: try the add first; only on failure reap the path,
 * remove it, unlock and prune its registration, then retry once.
 */

import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../core/fs-retry.js";
import { git } from "../../core/git/exec.js";
import type { GitResult } from "../../core/git/types.js";
import { reapGateProcesses } from "../gates.js";
import { pruneSweptWorktrees } from "./remove.js";
import type { AddWorktreeOptions, WorktreeTarget } from "./types.js";

/** True when `refs/heads/<branch>` exists in `repoRoot`. */
export async function branchExistsAt(
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  const res = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { allowFail: true },
  );
  return res.code === 0;
}

/**
 * Creates a worktree at `wtPath`, the kernel's only `git worktree add`.
 * The add is tried first, so a fresh path skips the /proc reap scan and the
 * unlock/prune spawns. Only on failure is a directory left at the path reaped
 * of gate processes and removed, its registration unlocked and pruned, and the
 * add retried once with rebuilt args: a stale, locked, or occupied entry never
 * fails the add, and a branch the failed attempt cut is attached rather than
 * re-cut. `startPoint` cuts `branch` only while the branch is absent; an
 * existing branch is attached, letting a crashed run's branch be resumed after
 * its tree was reclaimed.
 */
export async function addWorktree(
  repoRoot: string,
  wtPath: string,
  target: WorktreeTarget,
  opts: AddWorktreeOptions = {},
): Promise<GitResult> {
  const buildArgs = async (): Promise<string[]> => {
    const args = ["worktree", "add"];
    if (opts.quiet) args.push("-q");
    if ("detach" in target) {
      args.push("--detach", wtPath, target.detach);
    } else if (
      target.startPoint !== undefined &&
      !(await branchExistsAt(repoRoot, target.branch))
    ) {
      args.push("-b", target.branch, wtPath, target.startPoint);
    } else {
      args.push(wtPath, target.branch);
    }
    return args;
  };
  const env =
    opts.env === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(opts.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        );
  const first = await git(repoRoot, await buildArgs(), {
    allowFail: true,
    env,
  });
  if (first.code === 0) return first;
  await reapGateProcesses(wtPath);
  removeTreeSync(wtPath);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  // A locked registration survives prune; the tree is being recreated, so its
  // lock goes with it.
  await git(repoRoot, ["worktree", "unlock", wtPath], { allowFail: true });
  await pruneSweptWorktrees(repoRoot);
  return git(repoRoot, await buildArgs(), { allowFail: opts.allowFail, env });
}
