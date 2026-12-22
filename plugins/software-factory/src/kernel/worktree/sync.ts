/** Merging the goal head into a task branch before a check or an agent turn. */

import path from "node:path";
import { commitAll, isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import { WorktreeConflictError, unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import { gateScratchDirs } from "../gate-command.js";
import {
  COMPLETE_GIT_OUTPUT_BYTES,
  IncompleteGitEvidenceError,
  treeEntries,
} from "../integrate/preservation-evidence.js";
import {
  droppedSyncDiff,
  droppedSyncGoalChanges,
  syncGoalChanges,
} from "../integrate/preservation.js";
import type { SyncGoalChange } from "../integrate/types.js";
import type { GoalPaths, KernelRuntime } from "../types.js";
import { integrationHead, repoFor } from "./checkout.js";
import { mergeRef } from "./merge-ref.js";
import { taskRepoWorktrees } from "./trees.js";
import type { BranchSync, RepoBranchSync, SyncBranchOptions } from "./types.js";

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
 * Bounded LRU helpers — a hit refreshes recency via delete+set, storing
 * evicts the oldest key past the cap; keys are commit-hash-derived so
 * entries never go stale while their commits exist in the repo.
 */
function readBounded<V>(cache: Map<string, V>, key: string): V | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function storeBounded<V>(
  cache: Map<string, V>,
  cap: number,
  key: string,
  value: V,
): void {
  if (cap <= 0) return;
  cache.delete(key);
  while (cache.size >= cap) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

/**
 * Ancestry verdicts by (worktree, ancestor, descendant), unbounded for the
 * same scan reason as merge inventories (a lineage scan touches two
 * verdicts per merge, so any fixed cap thrashes cyclic scans over
 * long-lived branches; verdicts are booleans bounded by merges processed
 * in the run; only successful probes stored, failures throw uncached).
 */
const ancestorCache = new Map<string, boolean>();

async function isAncestorCached(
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

interface SyncMerge {
  commit: string;
  taskParent: string;
  goalParent: string;
}

interface DroppedSyncEntry {
  merge: string;
  path: string;
}

/**
 * Goal changes each sync merge's own result lost, by (worktree, merge
 * commit), judged against the goal parent it merged: the commit fixes every
 * input, so a verdict never goes stale. Unbounded for the same scan reason as
 * merge inventories; failures throw uncached.
 */
const lostAtMergeCache = new Map<string, ReadonlySet<string>>();

async function lostAtMerge(
  cwd: string,
  { commit, taskParent, goalParent }: SyncMerge,
): Promise<ReadonlySet<string>> {
  const key = `${path.resolve(cwd)}\0${commit}`;
  let lost = lostAtMergeCache.get(key);
  if (lost === undefined) {
    lost = new Set(
      await droppedSyncDiff(cwd, taskParent, goalParent, goalParent, commit),
    );
    lostAtMergeCache.set(key, lost);
  }
  return lost;
}

/**
 * Judgments by (worktree, goal head, commit), capped LRU. Every key part is
 * a commit hash or the worktree holding them, so a hit is exact: repeated
 * checks over an unchanged head/commit spawn no judgment git at all, while
 * a new commit or goal head misses and re-judges — a restored goal change
 * reads current, a superseding goal head re-judges, and a newly dropped
 * sync merge still flags. Failures are not cached, so unreadable evidence
 * throws again on the next check instead of reading as a stored verdict.
 */
const droppedGoalCache = new Map<string, DroppedSyncEntry[]>();
const MAX_DROPPED_GOAL_ENTRIES = 128;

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
 * `head` while its first parent does not already contain `head`. A
 * change counts as dropped only when the merge's own result lost it and
 * the current tree still lacks it: a task commit that deletes, moves or
 * reverts a file the merge kept is not a drop, a follow-up commit does
 * not hide one, and restoring the goal change clears it. No such merge
 * on the first-parent chain reports nothing. Incomplete lineage
 * evidence (dropped output or a failed `rev-list`) throws instead of
 * reading as no dropped change. The wrapper caches judgments by (cwd,
 * head, commit).
 */
function filterAcceptedDrops(
  entries: readonly DroppedSyncEntry[],
  acceptedDrops?: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const paths = new Set<string>();
  for (const { merge, path: droppedPath } of entries) {
    if (acceptedDrops?.get(merge.toLowerCase())?.has(droppedPath)) continue;
    paths.add(droppedPath);
  }
  return [...paths].sort();
}

async function droppedGoalChange(
  cwd: string,
  head: string,
  commit: string,
  acceptedDrops?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<string[]> {
  const key = `${path.resolve(cwd)}\0${head}\0${commit}`;
  let entries = readBounded(droppedGoalCache, key);
  if (entries === undefined) {
    entries = await computeDroppedGoalChange(cwd, head, commit);
    storeBounded(droppedGoalCache, MAX_DROPPED_GOAL_ENTRIES, key, entries);
  }
  return filterAcceptedDrops(entries, acceptedDrops);
}

/**
 * Merges on the first-parent chain of `commit` that brought goal lineage of
 * `head` in, newest first.
 */
async function goalLineageMerges(
  cwd: string,
  head: string,
  commit: string,
): Promise<SyncMerge[]> {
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
  const merges: SyncMerge[] = [];
  let current: string | undefined = commit;
  while (current) {
    const parents = parentsByCommit.get(current);
    if (!parents) break;
    const [taskParent = "", goalParent = ""] = parents;
    if (
      goalParent &&
      (await isAncestorCached(cwd, goalParent, head)) &&
      !(await isAncestorCached(cwd, head, taskParent))
    ) {
      merges.push({ commit: current, taskParent, goalParent });
    }
    current = parents[0];
  }
  return merges;
}

async function computeDroppedGoalChange(
  cwd: string,
  head: string,
  commit: string,
): Promise<DroppedSyncEntry[]> {
  const merges = await goalLineageMerges(cwd, head, commit);
  if (merges.length === 0) return [];
  const inventories: { merge: SyncMerge; changes: SyncGoalChange[] }[] = [];
  for (const merge of merges) {
    inventories.push({
      merge,
      changes: await syncGoalChanges(cwd, merge.taskParent, merge.goalParent),
    });
  }
  const [headEntries, resultEntries] = await Promise.all([
    treeEntries(cwd, head),
    treeEntries(cwd, commit),
  ]);
  const dropped: DroppedSyncEntry[] = [];
  const seen = new Set<string>();
  for (const { merge, changes } of inventories) {
    const lacking = droppedSyncGoalChanges(changes, headEntries, resultEntries);
    if (lacking.length === 0) continue;
    const lost = await lostAtMerge(cwd, merge);
    for (const droppedPath of lacking) {
      if (!lost.has(droppedPath)) continue;
      const entryKey = `${merge.commit}\0${droppedPath}`;
      if (seen.has(entryKey)) continue;
      seen.add(entryKey);
      dropped.push({ merge: merge.commit, path: droppedPath });
    }
  }
  return dropped.sort(
    (a, b) => a.path.localeCompare(b.path) || a.merge.localeCompare(b.merge),
  );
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
 * caller's one extra turn to resolve. A conflicted worktree refuses the
 * merge, reported as `refused` with its paths/cause as the detail.
 * Unreadable preservation evidence stops the sync as dropped/unresolved,
 * never current.
 */
export async function syncBranch(
  runtime: KernelRuntime,
  worktree: string,
  paths: GoalPaths = runtime.paths,
  options?: SyncBranchOptions,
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
  if (await isAncestorCached(worktree, head, commit)) {
    let dropped: string[];
    try {
      dropped = await droppedGoalChange(
        worktree,
        head,
        commit,
        options?.acceptedDrops,
      );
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
