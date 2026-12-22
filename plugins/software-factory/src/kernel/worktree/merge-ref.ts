/** Ref moves: aborting an in-flight merge, rewinding a worktree and merging a ref. */

import { GitError, git } from "../../core/git/exec.js";
import {
  mergeConflictScanPaths,
  WorktreeConflictError,
  worktreeConflicts,
} from "../../core/git/merge.js";
import type { MergeAttempt } from "./types.js";
import { UnrelatedHistoriesError } from "./unrelated-history.js";

/** Clears a merge left in flight before it can block the next one; true when there was one. */
export async function abortInFlightMerge(cwd: string): Promise<boolean> {
  const mergeHead = await git(
    cwd,
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    { allowFail: true },
  );
  if (mergeHead.code !== 0) return false;
  await git(cwd, ["merge", "--abort"]);
  return true;
}

/** Rewinds a worktree onto `ref`, dropping any in-flight merge and untracked files. */
export async function reseedWorktree(
  worktree: string,
  ref: string,
): Promise<void> {
  await abortInFlightMerge(worktree);
  await git(worktree, ["reset", "--hard", ref]);
  await git(worktree, ["clean", "-fd"]);
}

/**
 * Merges `ref` into the checkout at `cwd`. A conflict aborts the merge so no
 * state is left behind and returns the unmerged paths; any other refusal
 * (merge.ff=only, unrelated histories) leaves no merge state either, and git's
 * own reason is the only diagnosis, so it is thrown. With `leaveConflict` a
 * conflict stays in progress (MERGE_HEAD plus unmerged paths) for the caller's
 * turn to resolve; only a non-conflict refusal still throws.
 */
export async function mergeRef(
  cwd: string,
  ref: string,
  env: Record<string, string> | undefined,
  opts?: { leaveConflict?: boolean },
): Promise<MergeAttempt> {
  const conflicts = await worktreeConflicts(
    cwd,
    await mergeConflictScanPaths(cwd, ref),
  );
  if (conflicts.unmerged.length > 0 || conflicts.markers.length > 0) {
    throw new WorktreeConflictError("merge", conflicts);
  }
  const merge = await git(cwd, ["merge", "--no-edit", ref], {
    allowFail: true,
    env,
  });
  if (merge.code === 0) return { ok: true };
  const unrelated =
    merge.code !== 0 &&
    (merge.stderr + merge.stdout).includes(
      "refusing to merge unrelated histories",
    );
  const unmerged = await git(cwd, ["diff", "--name-only", "--diff-filter=U"], {
    allowFail: true,
  });
  const paths = unmerged.stdout
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean)
    .sort();
  if (opts?.leaveConflict) {
    const head = await git(
      cwd,
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { allowFail: true },
    );
    if (head.code !== 0 && paths.length === 0) {
      if (unrelated) {
        throw new UnrelatedHistoriesError(
          `merge --no-edit ${ref}`,
          merge.code,
          merge.stderr,
          merge.stdout,
          cwd,
          ref,
        );
      }
      throw new GitError(
        `merge --no-edit ${ref}`,
        merge.code,
        merge.stderr,
        merge.stdout,
      );
    }
    return { ok: false, paths };
  }
  const inFlight = await abortInFlightMerge(cwd);
  if (!inFlight && paths.length === 0) {
    if (unrelated) {
      throw new UnrelatedHistoriesError(
        `merge --no-edit ${ref}`,
        merge.code,
        merge.stderr,
        merge.stdout,
        cwd,
        ref,
      );
    }
    throw new GitError(
      `merge --no-edit ${ref}`,
      merge.code,
      merge.stderr,
      merge.stdout,
    );
  }
  return { ok: false, paths };
}
