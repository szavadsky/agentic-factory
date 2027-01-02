/**
 * Whether a merged repair's fix is present in every live task worktree. A
 * failure reported from a tree that predates the repair merge is not a
 * genuine recurrence; once every live tree carries the merge, the repair is
 * retired from the failure index and its requested-after-merge skips clear.
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../core/fs.js";
import { git } from "../core/git/exec.js";
import { taskBranchPrefix } from "./worktree/names.js";
import { listWorktrees, taskSlug } from "./worktree/sweep.js";
import type { KernelRuntime, State, StepRecord, TaskStatus } from "./types.js";

const LIVE_TREE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "pending",
  "ready",
  "running",
]);

interface TreeRef {
  repoRoot: string;
  path: string;
}

function mergeTargets(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  repairSlug: string,
): Map<string, string> | undefined {
  let latest: StepRecord | undefined;
  for (const record of records) {
    if (
      record.slug !== repairSlug ||
      record.step !== "merge" ||
      record.ok !== true
    ) {
      continue;
    }
    if (latest === undefined || record.seq > latest.seq) latest = record;
  }
  if (latest === undefined) return undefined;
  const targets = new Map<string, string>();
  for (const move of latest.refMoves ?? []) {
    if (move.to) targets.set(canonicalPath(move.repoRoot), move.to);
  }
  const primaryRoot = runtime.paths?.repoRoot;
  if (targets.size === 0 && latest.commit && primaryRoot) {
    targets.set(canonicalPath(primaryRoot), latest.commit);
  }
  return targets;
}

async function liveTaskWorktrees(
  runtime: KernelRuntime,
  state: Pick<State, "tasks">,
): Promise<TreeRef[] | undefined> {
  const paths = runtime.paths;
  if (!paths?.goalDir) return undefined;
  if (!runtime.repoPaths || runtime.repoPaths.length === 0) return undefined;
  const repoPaths = runtime.repoPaths;
  for (const repoPath of repoPaths) {
    if (!fs.existsSync(path.join(repoPath.repoRoot, ".git"))) return undefined;
  }
  const prefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const worktrees: TreeRef[] = [];
  for (const repoPath of repoPaths) {
    for (const entry of await listWorktrees(repoPath.repoRoot)) {
      const slug = taskSlug(entry, prefix);
      if (slug === undefined) continue;
      const status = state.tasks[slug]?.status;
      if (status === undefined || !LIVE_TREE_STATUSES.has(status)) continue;
      if (!fs.existsSync(entry.path)) continue;
      worktrees.push({ repoRoot: repoPath.repoRoot, path: entry.path });
    }
  }
  return worktrees;
}

/**
 * True when the repair has merged and its squash commit is an ancestor of
 * every live task worktree of each repo it changed. A runtime that cannot
 * name its repos cannot prove this and returns false; no live task trees
 * means every tree still able to run gates starts from the goal head that
 * already carries the merge.
 */
export async function mergedRepairInAllTrees(
  runtime: KernelRuntime,
  state: Pick<State, "tasks">,
  records: readonly StepRecord[],
  repairSlug: string,
): Promise<boolean> {
  if (state.tasks[repairSlug]?.status !== "merged") return false;
  const targets = mergeTargets(runtime, records, repairSlug);
  if (targets === undefined) return false;
  const worktrees = await liveTaskWorktrees(runtime, state);
  if (worktrees === undefined) return false;
  if (worktrees.length === 0) return true;
  if (targets.size === 0) return false;
  for (const worktree of worktrees) {
    const commit = targets.get(canonicalPath(worktree.repoRoot));
    if (commit === undefined) continue;
    const res = await git(
      worktree.path,
      ["merge-base", "--is-ancestor", commit, "HEAD"],
      { allowFail: true },
    );
    if (res.code !== 0) return false;
  }
  return true;
}
