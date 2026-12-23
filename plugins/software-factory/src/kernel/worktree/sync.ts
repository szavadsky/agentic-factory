/** Merging the goal head into a task branch before a check or an agent turn. */

import path from "node:path";
import { commitAll, isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import { WorktreeConflictError, unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import { gateScratchDirs } from "../gate-command.js";
import type { GoalPaths, KernelRuntime } from "../types.js";
import { integrationHead, repoFor } from "./checkout.js";
import { mergeRef } from "./merge-ref.js";
import { taskRepoWorktrees } from "./trees.js";
import type { BranchSync, RepoBranchSync } from "./types.js";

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
 * Ancestry verdicts by (worktree, ancestor, descendant), unbounded for the
 * same scan reason as merge inventories (a lineage scan touches two
 * verdicts per merge, so any fixed cap thrashes cyclic scans over
 * long-lived branches; verdicts are booleans bounded by merges processed
 * in the run; only successful probes stored, failures throw uncached).
 */
const ancestorCache = new Map<string, boolean>();

export async function isAncestorCached(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const key = `${path.resolve(cwd)}\0${ancestor}\0${descendant}`;
  const hit = ancestorCache.get(key);
  if (hit !== undefined) return hit;
  const result = await isAncestor(cwd, ancestor, descendant);
  ancestorCache.set(key, result);
  return result;
}

/**
 * Merges the repo's current goal head into the task branch checked out at
 * `worktree`.
 * A branch that already contains the head merges nothing, so consecutive
 * checks stay idempotent: a merge already in the branch is not re-judged.
 * An uncommitted tree is committed under the repo identity first (every turn
 * end commits, so a dirty tree here is crash residue or an operator edit),
 * then merged. A clean merge is committed under the repo identity; a conflict
 * stays in flight for the caller's one extra turn to resolve. A conflicted
 * worktree refuses the merge, reported as `refused` with its paths/cause as
 * the detail.
 */
export async function syncBranch(
  runtime: KernelRuntime,
  worktree: string,
  paths: GoalPaths = runtime.paths,
): Promise<BranchSync> {
  const head = await integrationHead(runtime, paths);
  const { commit, inFlight } = await headAndMergeHead(worktree);
  if (inFlight) {
    return {
      kind: "conflict",
      head: inFlight,
      paths: await inFlightPaths(worktree, inFlight),
    };
  }
  if (await isAncestorCached(worktree, head, commit))
    return { kind: "current", head, commit };
  try {
    await commitAll(
      repoFor(runtime, paths),
      worktree,
      "factory: commit uncommitted work before sync",
      { exclude: gateScratchDirs(runtime.configs.repo.gates) },
    );
    const attempt = await mergeRef(
      worktree,
      head,
      repoFor(runtime, paths).identityEnv(),
      {
        leaveConflict: true,
      },
    );
    if (!attempt.ok) return { kind: "conflict", head, paths: attempt.paths };
    return { kind: "merged", head, commit: await headCommit(worktree) };
  } catch (error) {
    if (error instanceof WorktreeConflictError)
      return { kind: "refused", head, detail: error.message };
    throw error;
  }
}

/**
 * Syncs every repo's task worktree to that repo's own goal head. Each repo
 * merges independently: a conflict in one is reported under its name and
 * never stops or undoes another's merge. The result lists every repo
 * in manifest order, those with nothing new included.
 */
export async function syncTaskRepos(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
): Promise<RepoBranchSync[]> {
  const results: RepoBranchSync[] = [];
  for (const { paths, path: worktree } of await taskRepoWorktrees(
    runtime,
    slug,
    primaryWorktree,
  )) {
    const repo = path.basename(paths.repoRoot);
    try {
      results.push({
        repo,
        repoRoot: paths.repoRoot,
        sync: await syncBranch(runtime, worktree, paths),
      });
    } catch (error) {
      throw new Error(
        `syncing the goal head into repo ${repo} failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  return results;
}
