/** Reclaiming one task's trees and launch folders at its terminal fact, mid-launch. */

import fs from "node:fs";
import { canonicalPath } from "../../core/fs.js";
import type { GoalPaths, TaskTree } from "../types.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import {
  deriveSweepState,
  isProtected,
  listWorktrees,
  taskSlug,
  tryRemoveWorktree,
} from "./sweep.js";
import {
  TERMINAL,
  noteRemovalSuccess,
  reclaimStateFor,
  reportRemovalFailure,
} from "./reclaim-state.js";
import { pruneSweptWorktrees } from "./remove.js";
import { taskTreeSeam } from "./backend.js";
import { reclaimLaunchFolders } from "./folder-reclaim.js";
import { repoTaskWorktreePath, taskBranchPrefix } from "./names.js";
import type { SweepRuntime, SweepState, TaskTreeSeam } from "./types.js";
import { reclaimTaskBaseline } from "../agent/launch-baseline.js";

/** Reclaims one slug's trees and launch folders when its derived status is terminal and no record of the slug is open. */
async function reclaimSlug(
  runtime: SweepRuntime,
  state: SweepState,
  slug: string,
): Promise<string[]> {
  const status = state.tasks[slug]?.status;
  if (status === undefined || !TERMINAL.has(status)) {
    reclaimStateFor(runtime).failed.delete(slug);
    return [];
  }
  if (state.records.some((r) => r.slug === slug && !r.endedAt)) return [];
  reclaimTaskBaseline(runtime.paths.recordsDir, slug);
  const seam = taskTreeSeam(runtime);
  const folders = reclaimLaunchFolders(runtime, state, slug);
  const removed = folders.failed
    ? []
    : seam
      ? await reclaimBackendTree(runtime, seam, slug)
      : await reclaimKernelTrees(runtime, slug);
  const wtFailed = reclaimStateFor(runtime).failed.has(slug);
  if (wtFailed || folders.failed) reclaimStateFor(runtime).failed.add(slug);
  else reclaimStateFor(runtime).failed.delete(slug);
  return removed;
}

async function reclaimBackendTree(
  runtime: SweepRuntime,
  seam: TaskTreeSeam,
  slug: string,
): Promise<string[]> {
  let tree: TaskTree | undefined;
  try {
    tree = (await seam.backend.listTaskTrees(seam.ctx)).find(
      (candidate) => candidate.slug === slug,
    );
  } catch (err) {
    reportRemovalFailure(runtime, slug, slug, err);
    return [];
  }
  if (tree === undefined) {
    reclaimStateFor(runtime).failed.delete(slug);
    return [];
  }
  try {
    await seam.backend.removeTaskTree(seam.ctx, { slug });
  } catch (err) {
    reportRemovalFailure(runtime, slug, slug, err);
    return [];
  }
  noteRemovalSuccess(runtime, slug, slug);
  return tree.repos.map((entry) => canonicalPath(entry.path));
}

async function reclaimKernelTrees(
  runtime: SweepRuntime,
  slug: string,
): Promise<string[]> {
  const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const removed: string[] = [];
  let failed = false;
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const result = await reclaimKernelRepoTrees(
      runtime,
      slug,
      branchPrefix,
      index,
      paths,
    );
    removed.push(...result.removed);
    if (result.failed) failed = true;
  }
  if (failed) reclaimStateFor(runtime).failed.add(slug);
  else reclaimStateFor(runtime).failed.delete(slug);
  return removed;
}

async function reclaimKernelRepoTrees(
  runtime: SweepRuntime,
  slug: string,
  branchPrefix: string,
  index: number,
  paths: GoalPaths,
): Promise<{ removed: string[]; failed: boolean }> {
  const repo = runtime.repos[index] ?? runtime.repo;
  const removed: string[] = [];
  let failed = false;
  let entries: WorktreeEntry[];
  try {
    entries = await listWorktrees(paths.repoRoot);
  } catch (err) {
    reportRemovalFailure(runtime, slug, slug, err);
    return { removed, failed: true };
  }
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  let removedHere = 0;
  let matched = false;
  for (const entry of entries) {
    if (taskSlug(entry, branchPrefix) !== slug) continue;
    matched = true;
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    if (
      await tryRemoveWorktree(runtime, repo, paths.repoRoot, resolved, slug)
    ) {
      removed.push(resolved);
      removedHere += 1;
    } else {
      failed = true;
    }
  }
  if (!matched) {
    // A failed first removal may deregister the tree while its directory
    // remains; the retry must still find it.
    const conventional = canonicalPath(
      repoTaskWorktreePath(runtime, slug, paths),
    );
    if (
      fs.existsSync(conventional) &&
      !isProtected(conventional, root, checkout)
    ) {
      if (
        await tryRemoveWorktree(
          runtime,
          repo,
          paths.repoRoot,
          conventional,
          slug,
        )
      ) {
        removed.push(conventional);
        removedHere += 1;
      } else {
        failed = true;
      }
    }
  }
  if (removedHere > 0) await pruneSweptWorktrees(paths.repoRoot);
  return { removed, failed };
}

/**
 * Reclaims a task's trees and launch folders at its terminal fact (merged,
 * cancelled, finished): only when the derived status is terminal and no turn
 * of the slug is open. Parked tasks keep their trees and folders, so a tree
 * or folder a pending kept-land or steward resolve needs survives until a
 * terminal fact lands without it. Branches stay. A failed removal is
 * reported once, retried at the next terminal fact (every slug still in the
 * failed set is retried first) or the next launch sweep, and never throws:
 * any error raised anywhere in this function (for example a store read
 * failure while deriving state) is reported as a removal failure and yields
 * no removed paths. Returns the canonical worktree paths removed.
 */
export async function reclaimTaskTree(
  runtime: SweepRuntime,
  slug: string,
): Promise<string[]> {
  try {
    const state = await deriveSweepState(runtime);
    const removed: string[] = [];
    for (const failedSlug of [...reclaimStateFor(runtime).failed]) {
      if (failedSlug === slug) continue;
      removed.push(...(await reclaimSlug(runtime, state, failedSlug)));
    }
    removed.push(...(await reclaimSlug(runtime, state, slug)));
    return removed;
  } catch (err) {
    reportRemovalFailure(runtime, slug, slug, err);
    return [];
  }
}
