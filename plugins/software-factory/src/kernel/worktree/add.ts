/** The one worktree-add site: clear the path, prune stale registrations, add. */

import fs from "node:fs";
import path from "node:path";
import { git } from "../../core/git/exec.js";
import type { GitResult } from "../../core/git/types.js";
import { reapGateProcesses } from "../gates.js";
import { pruneSweptWorktrees } from "./sweep.js";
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
 * A directory left at the path is reaped of gate processes and removed first,
 * and its registration is unlocked and pruned, so a stale entry never fails
 * the add. `startPoint` cuts `branch` only while the branch is absent; an
 * existing branch is attached, letting a crashed run's branch be resumed after
 * its tree was reclaimed.
 */
export async function addWorktree(
  repoRoot: string,
  wtPath: string,
  target: WorktreeTarget,
  opts: AddWorktreeOptions = {},
): Promise<GitResult> {
  await reapGateProcesses(wtPath);
  fs.rmSync(wtPath, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  // A locked registration survives prune; the tree is being recreated, so its
  // lock goes with it.
  await git(repoRoot, ["worktree", "unlock", wtPath], { allowFail: true });
  await pruneSweptWorktrees(repoRoot);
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
  const env =
    opts.env === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(opts.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        );
  return git(repoRoot, args, { allowFail: opts.allowFail, env });
}
