/** Reclaiming retired launch folders alongside worktree reclaim and sweep. */

import { canonicalPath } from "../../core/fs.js";
import { reclaimRetiredBaselines } from "../agent/launch-baseline.js";
import {
  launchIdentityFor,
  launchIdentityKey,
} from "../agent/launch-folder.js";
import { listGoalLaunchFolders } from "../agent/launch-folder-list.js";
import { removeFolderSync } from "../agent/launch-folder-store.js";
import type { LaunchFolderIdentity } from "../agent/launch-folder-types.js";
import { TERMINAL, noteRemovalSuccess, reportRemovalFailure } from "./sweep.js";
import type { SweepRuntime, SweepState } from "./types.js";

function hasOpenTaskRecord(state: SweepState, slug: string): boolean {
  return state.records.some((r) => r.slug === slug && !r.endedAt);
}

function hasOpenGoalRecord(
  runtime: SweepRuntime,
  state: SweepState,
  identity: Exclude<LaunchFolderIdentity, { kind: "task" }>,
): boolean {
  const key = launchIdentityKey(identity);
  return state.records.some(
    (r) =>
      !r.endedAt && launchIdentityKey(launchIdentityFor(runtime, r)) === key,
  );
}

function isLaunchFolderOwnerRetired(
  runtime: SweepRuntime,
  state: SweepState,
  identity: LaunchFolderIdentity,
): boolean {
  if (identity.kind === "task") {
    const status = state.tasks[identity.slug]?.status;
    return (
      status !== undefined &&
      TERMINAL.has(status) &&
      !hasOpenTaskRecord(state, identity.slug)
    );
  }
  return state.goal === "done" && !hasOpenGoalRecord(runtime, state, identity);
}

function tryRemoveLaunchFolder(
  runtime: SweepRuntime,
  folderPath: string,
  slug?: string,
): { removed: boolean; failed: boolean } {
  const key = canonicalPath(folderPath);
  try {
    const removed = removeFolderSync(folderPath);
    if (removed) noteRemovalSuccess(runtime, key, undefined, "launch folder");
    return { removed, failed: false };
  } catch (err) {
    reportRemovalFailure(runtime, key, slug, err, "launch folder");
    return { removed: false, failed: true };
  }
}

/**
 * Reclaims launch folders whose owner has retired according to `state`.
 * When `slug` is given, only that task's folders are considered; otherwise
 * every retired task baseline, task folder and (once the goal is done) retired
 * goal-level role folder is considered. Parked, unmerged and open-turn owners
 * survive.
 */
export function reclaimLaunchFolders(
  runtime: SweepRuntime,
  state: SweepState,
  slug?: string,
): { removed: string[]; failed: boolean } {
  if (slug === undefined) {
    reclaimRetiredBaselines(runtime.paths.recordsDir, (taskSlug) => {
      const status = state.tasks[taskSlug]?.status;
      return (
        status !== undefined &&
        TERMINAL.has(status) &&
        !hasOpenTaskRecord(state, taskSlug)
      );
    });
  }
  const removed: string[] = [];
  let failed = false;
  for (const { folderPath, identity } of listGoalLaunchFolders(runtime.paths)) {
    if (slug !== undefined) {
      if (identity.kind !== "task" || identity.slug !== slug) continue;
    }
    if (!isLaunchFolderOwnerRetired(runtime, state, identity)) continue;
    const ownerSlug = identity.kind === "task" ? identity.slug : undefined;
    const result = tryRemoveLaunchFolder(runtime, folderPath, ownerSlug);
    if (result.removed) removed.push(canonicalPath(folderPath));
    if (result.failed) failed = true;
  }
  return { removed, failed };
}
