/** Syncing every sibling repo's goal head into its task worktree before merge. */

import path from "node:path";
import { makeCause } from "../cause.js";
import { abortMerge } from "../merge-conflict.js";
import { acceptedSyncDropsForTask } from "../sync-drop-acceptance.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import { syncBranch } from "../worktree/sync.js";
import { taskRepoWorktrees } from "../worktree/trees.js";
import type { StewardAttempt } from "./types.js";

/**
 * Merges each sibling repo's own goal head into its task worktree, so a
 * multi-repo task tree follows base in every repo, not only the primary. The
 * primary is left to `prepareMerge`. A sibling conflict is aborted and ends the
 * attempt with `base-conflict` naming the repo. Siblings merged before it stay
 * merged, and a retry finds them current.
 */
async function syncSiblingBranch(
  runtime: KernelRuntime,
  slug: string,
  repo: string,
  worktree: string,
  paths: Parameters<typeof syncBranch>[2],
  loadRecords: () => Promise<StepRecord[]>,
) {
  const sync = await syncBranch(runtime, worktree, paths);
  if (sync.kind !== "dropped" || sync.paths.length === 0) return sync;
  const acceptedDrops = acceptedSyncDropsForTask(
    await loadRecords(),
    slug,
    repo,
  );
  if (acceptedDrops.size === 0) return sync;
  return syncBranch(runtime, worktree, paths, { acceptedDrops });
}

export async function syncSiblingRepos(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
): Promise<StewardAttempt | undefined> {
  const trees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  let records: StepRecord[] | undefined;
  const loadRecords = async () =>
    (records ??= await runtime.store.listRecords());
  for (const { paths, path: worktree } of trees.slice(1)) {
    const repo = path.basename(paths.repoRoot);
    const sync = await syncSiblingBranch(
      runtime,
      slug,
      repo,
      worktree,
      paths,
      loadRecords,
    );
    if (sync.kind === "refused") {
      await abortMerge(worktree);
      return {
        ok: false,
        cause: makeCause("base-conflict", `${repo}: ${sync.detail}`),
        agentTurn: false,
      };
    }
    if (sync.kind === "current" || sync.kind === "merged") continue;
    await abortMerge(worktree);
    const shown = sync.paths.slice(0, 20);
    const named = shown.length
      ? `${shown.map((file) => `${repo}/${file}`).join(", ")}${
          sync.paths.length > shown.length
            ? `, +${sync.paths.length - shown.length} more`
            : ""
        }`
      : sync.kind === "dropped" && sync.detail
        ? `${repo}: ${sync.detail}`
        : `${repo}: git reported no unmerged paths`;
    return {
      ok: false,
      cause: makeCause("base-conflict", named),
      agentTurn: false,
    };
  }
  return undefined;
}
