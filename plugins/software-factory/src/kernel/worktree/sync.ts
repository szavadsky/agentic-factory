/** Merging the goal head into a task branch before a check or an agent turn. */

import { isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import { unmergedFiles } from "../../core/git/merge.js";
import type { KernelRuntime } from "../types.js";
import { integrationHead, mergeRef } from "./checkout.js";
import type { BranchSync } from "./types.js";

async function headCommit(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
}

/**
 * HEAD and MERGE_HEAD in one spawn. `rev-parse` echoes an unresolvable name
 * instead of its hash (non-zero exit, or zero when a worktree file of that name
 * exists), so a missing MERGE_HEAD reads as the literal name after HEAD's hash
 * whatever the exit code; an unborn HEAD still fails loudly.
 */
async function headAndMergeHead(
  cwd: string,
): Promise<{ commit: string; inFlight: string | null }> {
  const res = await git(cwd, ["rev-parse", "HEAD", "MERGE_HEAD"], {
    allowFail: true,
  });
  const [commit = "", inFlight = ""] = res.stdout
    .split("\n")
    .map((line) => line.trim());
  if (commit && commit !== "HEAD" && inFlight === "MERGE_HEAD")
    return { commit, inFlight: null };
  if (res.code === 0) return { commit, inFlight };
  throw new GitError(
    "rev-parse HEAD MERGE_HEAD",
    res.code,
    res.stderr,
    res.stdout,
  );
}

async function cleanTree(cwd: string): Promise<boolean> {
  const status = await git(cwd, ["status", "--porcelain"], { allowFail: true });
  return status.code === 0 && status.stdout.trim() === "";
}

/**
 * Paths of a merge already in flight: the unmerged set, or a fully staged
 * merge's diff against the head it was merging (crash after `git add`).
 */
async function inFlightPaths(cwd: string, head: string): Promise<string[]> {
  const unmerged = await unmergedFiles(cwd);
  if (unmerged.length > 0) return unmerged;
  const diff = await git(cwd, ["diff", "--name-only", "HEAD", head], {
    allowFail: true,
  });
  return diff.stdout
    .split("\n")
    .map((path) => path.trim())
    .filter(Boolean)
    .sort();
}

/**
 * Merges the current goal head into the task branch checked out at `worktree`.
 * A branch that already contains the head merges nothing, so consecutive
 * checks stay idempotent. A dirty tree is left untouched: those edits are the
 * agent's, not the kernel's to fold into a merge. A clean merge is committed
 * under the repo identity, which is how containment reads it as the kernel's;
 * a conflict stays in flight for the caller's one extra turn to resolve.
 */
export async function syncBranch(
  runtime: KernelRuntime,
  worktree: string,
): Promise<BranchSync> {
  const head = await integrationHead(runtime);
  const { commit, inFlight } = await headAndMergeHead(worktree);
  if (inFlight) {
    return {
      kind: "conflict",
      head: inFlight,
      paths: await inFlightPaths(worktree, inFlight),
    };
  }
  if (await isAncestor(worktree, head, commit))
    return { kind: "current", head, commit };
  if (!(await cleanTree(worktree))) return { kind: "dirty", head, commit };
  const attempt = await mergeRef(worktree, head, runtime.repo.identityEnv(), {
    leaveConflict: true,
  });
  if (!attempt.ok) return { kind: "conflict", head, paths: attempt.paths };
  return { kind: "merged", head, commit: await headCommit(worktree) };
}
