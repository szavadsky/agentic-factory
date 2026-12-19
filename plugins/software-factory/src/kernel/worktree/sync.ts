/** Merging the goal head into a task branch before a check or an agent turn. */

import path from "node:path";
import { commitAll, isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import { unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import { gateScratchDirs } from "../gate-command.js";
import {
  COMPLETE_GIT_OUTPUT_BYTES,
  IncompleteGitEvidenceError,
} from "../integrate/preservation-evidence.js";
import { droppedSyncDiff } from "../integrate/preservation.js";
import type { GoalPaths, KernelRuntime } from "../types.js";
import { integrationHead, mergeRef, repoFor } from "./checkout.js";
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
 * Goal changes a sync resolution lost, judged on its own parents: the
 * first parent is the task side the merge started from and the second is
 * the goal side it merged, so the check compares against the merge base of
 * the two parents even though `commit` already contains `head` — the landing
 * preservation check cannot see the loss once the base includes it. One
 * `git rev-list --parents <commit> ^<head>` spawn builds a commit→parents
 * map bounded to commits not ancestors of `head`; walking first parents
 * from `commit` (newest first) selects the merges that brought goal lineage
 * in — every merge whose second parent is an ancestor of the current
 * `head` while its first parent does not already contain `head` — and
 * judges all of them against the current tree, so a follow-up commit
 * neither hides a drop nor keeps flagging once the goal change is
 * restored. No such merge on the first-parent chain reports nothing.
 * Incomplete lineage evidence (dropped output or a failed `rev-list`)
 * throws instead of reading as no dropped change.
 */
async function droppedGoalChange(
  cwd: string,
  head: string,
  commit: string,
): Promise<string[]> {
  const res = await git(cwd, ["rev-list", "--parents", commit, `^${head}`], {
    allowFail: true,
    maxOutputBytes: COMPLETE_GIT_OUTPUT_BYTES,
  });
  const droppedBytes = res.outputDroppedBytes ?? 0;
  if (droppedBytes > 0)
    throw new IncompleteGitEvidenceError(
      `git rev-list --parents ${commit} output dropped ${droppedBytes} bytes; inventory incomplete`,
    );
  if (res.code !== 0) {
    const detail =
      res.stderr
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean)
        ?.slice(0, 300) ?? "";
    throw new IncompleteGitEvidenceError(
      `git rev-list --parents ${commit} failed (exit ${res.code}): ${detail}`,
    );
  }
  const parentsByCommit = new Map<string, string[]>();
  for (const line of res.stdout.split("\n")) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0 || !parts[0]) continue;
    const [id, ...parents] = parts;
    parentsByCommit.set(id, parents);
  }
  const dropped = new Set<string>();
  let current: string | undefined = commit;
  while (current) {
    const parents = parentsByCommit.get(current);
    if (!parents) break;
    const [taskParent = "", goalParent = ""] = parents;
    if (
      goalParent &&
      (await isAncestor(cwd, goalParent, head)) &&
      !(await isAncestor(cwd, head, taskParent))
    ) {
      for (const path of await droppedSyncDiff(
        cwd,
        taskParent,
        goalParent,
        head,
        commit,
      ))
        dropped.add(path);
    }
    current = parents[0];
  }
  return [...dropped].sort();
}

/**
 * Merges the repo's current goal head into the task branch checked out at
 * `worktree`.
 * A branch that already contains the head merges nothing, so consecutive
 * checks stay idempotent — unless a merge commit on the first-parent
 * chain brought the head in (later commits do not hide it) dropped a goal
 * change, which is flagged instead of read as current. An uncommitted tree
 * is committed under the repo identity first (every turn end commits, so a
 * dirty tree here is crash residue or an operator edit), then merged. A
 * clean merge is committed under the repo identity, which is how
 * containment reads it as the kernel's; a conflict stays in flight for the
 * caller's one extra turn to resolve. Unreadable preservation evidence
 * stops the sync as dropped/unresolved, never current.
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
  if (await isAncestor(worktree, head, commit)) {
    let dropped: string[];
    try {
      dropped = await droppedGoalChange(worktree, head, commit);
    } catch (err) {
      if (err instanceof IncompleteGitEvidenceError)
        return {
          kind: "dropped",
          head,
          commit,
          paths: [],
          detail: err.message,
        };
      throw err;
    }
    if (dropped.length > 0)
      return { kind: "dropped", head, commit, paths: dropped };
    return { kind: "current", head, commit };
  }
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
