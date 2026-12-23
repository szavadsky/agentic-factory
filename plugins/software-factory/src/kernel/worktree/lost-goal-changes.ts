/** Goal changes a sync merge lost that a task branch's tree still lacks. */

import path from "node:path";
import { git } from "../../core/git/exec.js";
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
import { isAncestorCached } from "./sync.js";
import type { LostGoalChange } from "./types.js";

interface SyncMerge {
  commit: string;
  taskParent: string;
  goalParent: string;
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

/** Output of an inventory git command, throwing when it is incomplete. */
async function completeGit(cwd: string, args: string[]): Promise<string> {
  const res = await git(cwd, args, {
    allowFail: true,
    maxOutputBytes: COMPLETE_GIT_OUTPUT_BYTES,
  });
  const label = `git ${args.join(" ")}`;
  const droppedBytes = res.outputDroppedBytes ?? 0;
  if (droppedBytes > 0)
    throw new IncompleteGitEvidenceError(
      `${label} output dropped ${droppedBytes} bytes; inventory incomplete`,
    );
  if (res.code !== 0) {
    const detail =
      res.stderr
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean)
        ?.slice(0, 300) ?? "";
    throw new IncompleteGitEvidenceError(
      `${label} failed (exit ${res.code}): ${detail}`,
    );
  }
  return res.stdout;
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
  const stdout = await completeGit(cwd, [
    "rev-list",
    "--parents",
    commit,
    `^${head}`,
  ]);
  const parentsByCommit = new Map<string, string[]>();
  for (const line of stdout.split("\n")) {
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

async function computeLostGoalChanges(
  cwd: string,
  head: string,
  commit: string,
): Promise<LostGoalChange[]> {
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
  /** Lost path to the goal parent of the newest merge that lost it. */
  const lostPaths = new Map<string, string>();
  for (const { merge, changes } of inventories) {
    const lacking = droppedSyncGoalChanges(changes, headEntries, resultEntries);
    if (lacking.length === 0) continue;
    const lost = await lostAtMerge(cwd, merge);
    for (const lostPath of lacking) {
      if (lost.has(lostPath) && !lostPaths.has(lostPath))
        lostPaths.set(lostPath, merge.goalParent);
    }
  }
  const changes: LostGoalChange[] = [];
  for (const [lostPath, goalParent] of lostPaths) {
    const goalCommit = (
      await completeGit(cwd, [
        "--literal-pathspecs",
        "log",
        "-1",
        "--format=%H",
        goalParent,
        "--",
        lostPath,
      ])
    ).trim();
    changes.push({ path: lostPath, commit: goalCommit });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Judgments by (worktree, goal head, commit), capped LRU. Every key part is
 * a commit hash or the worktree holding them, so a hit is exact: repeated
 * turns over an unchanged head/commit spawn no judgment git at all, while
 * a new commit or goal head misses and re-judges. Failures are not cached,
 * so unreadable evidence throws again on the next call.
 */
const lostChangesCache = new Map<string, LostGoalChange[]>();
const MAX_LOST_CHANGES_ENTRIES = 128;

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
 * change counts as lost only when the merge's own result lost it and
 * the current tree still lacks it: a task commit that deletes, moves or
 * reverts a file the merge kept is not a loss, a follow-up commit does
 * not hide one, and restoring the goal change clears it. No such merge
 * on the first-parent chain reports nothing. Incomplete lineage
 * evidence (dropped output or a failed git command) throws
 * IncompleteGitEvidenceError instead of reading as nothing lost.
 */
export async function lostGoalChanges(
  cwd: string,
  head: string,
  commit: string,
): Promise<LostGoalChange[]> {
  const key = `${path.resolve(cwd)}\0${head}\0${commit}`;
  let changes = readBounded(lostChangesCache, key);
  if (changes === undefined) {
    changes = await computeLostGoalChanges(cwd, head, commit);
    storeBounded(lostChangesCache, MAX_LOST_CHANGES_ENTRIES, key, changes);
  }
  return changes;
}
