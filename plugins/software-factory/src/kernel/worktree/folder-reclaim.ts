/** Reclaiming retired launch folders alongside worktree reclaim and sweep. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath, isENOENT } from "../../core/fs.js";
import { reclaimRetiredBaselines } from "../agent/launch-baseline.js";
import {
  launchIdentityFor,
  launchIdentityKey,
  legacyLaunchFoldersRoot,
} from "../agent/launch-folder.js";
import { listGoalLaunchFolders } from "../agent/launch-folder-list.js";
import { removeFolderSync } from "../agent/launch-folder-store.js";
import type { LaunchFolderIdentity } from "../agent/launch-folder-types.js";
import { LAUNCH_FOLDERS_DIR } from "../agent/launch-folder-types.js";
import { taskWorktreesRoot } from "./names.js";
import {
  TERMINAL,
  noteRemovalSuccess,
  reportRemovalFailure,
} from "./reclaim-state.js";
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

/** Removes empty `<goal>` and `.folders` directories left behind after folder reclaim. */
function pruneEmptyFolderParents(folderPath: string): void {
  const goalDir = path.dirname(folderPath);
  const foldersRoot = path.dirname(goalDir);
  if (path.basename(foldersRoot) !== LAUNCH_FOLDERS_DIR) return;
  for (const dir of [goalDir, foldersRoot]) {
    try {
      fs.rmdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") {
        return;
      }
      throw err;
    }
  }
}

function tryRemoveLaunchFolder(
  runtime: SweepRuntime,
  folderPath: string,
  slug?: string,
): { removed: boolean; failed: boolean } {
  const key = canonicalPath(folderPath);
  try {
    const removed = removeFolderSync(folderPath);
    if (removed) {
      pruneEmptyFolderParents(folderPath);
      noteRemovalSuccess(runtime, key, undefined, "launch folder");
    }
    return { removed, failed: false };
  } catch (err) {
    reportRemovalFailure(runtime, key, slug, err, "launch folder");
    return { removed: false, failed: true };
  }
}

/**
 * Roots that may hold launch folders for this goal: the goal checkout, the
 * legacy root beside worktrees, and the task worktree root(s) in scope.
 */
function launchFolderSearchRoots(
  runtime: SweepRuntime,
  slug?: string,
): string[] {
  const roots = new Set<string>([
    runtime.paths.goalCheckout,
    path.dirname(legacyLaunchFoldersRoot(runtime.paths)),
  ]);
  if (slug !== undefined) {
    roots.add(taskWorktreesRoot(runtime, slug));
  } else {
    const tasksDir = path.dirname(taskWorktreesRoot(runtime, "x"));
    try {
      for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
        if (entry.isDirectory()) roots.add(path.join(tasksDir, entry.name));
      }
    } catch (err) {
      if (!isENOENT(err)) throw err;
    }
  }
  return [...roots];
}

function findRetiredLaunchFolders(
  runtime: SweepRuntime,
  state: SweepState,
  slug?: string,
): { folderPath: string; identity: LaunchFolderIdentity }[] {
  const seen = new Set<string>();
  const found: { folderPath: string; identity: LaunchFolderIdentity }[] = [];
  for (const root of launchFolderSearchRoots(runtime, slug)) {
    for (const entry of listGoalLaunchFolders(root, runtime.paths.goalDir)) {
      const key = canonicalPath(entry.folderPath);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        slug !== undefined &&
        (entry.identity.kind !== "task" || entry.identity.slug !== slug)
      ) {
        continue;
      }
      if (!isLaunchFolderOwnerRetired(runtime, state, entry.identity)) continue;
      found.push(entry);
    }
  }
  return found;
}

/**
 * Reclaims launch folders whose owner has retired according to `state`.
 * Scans task worktrees, the goal checkout (for goal-level roles and trivial
 * tasks), and the legacy `.folders` root beside worktrees. When `slug` is
 * given, only that task's folders are considered; otherwise every retired task
 * baseline, task folder and (once the goal is done) retired goal-level role
 * folder is considered. Parked, unmerged and open-turn owners survive.
 */
export function reclaimLaunchFolders(
  runtime: SweepRuntime,
  state: SweepState,
  slug?: string,
): { removed: string[]; failed: boolean; failedSlugs: Set<string> } {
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
  const failedSlugs = new Set<string>();
  let failed = false;
  for (const { folderPath, identity } of findRetiredLaunchFolders(
    runtime,
    state,
    slug,
  )) {
    const ownerSlug = identity.kind === "task" ? identity.slug : undefined;
    const result = tryRemoveLaunchFolder(runtime, folderPath, ownerSlug);
    if (result.removed) removed.push(canonicalPath(folderPath));
    if (result.failed) {
      failed = true;
      if (ownerSlug !== undefined) failedSlugs.add(ownerSlug);
    }
  }
  return { removed, failed, failedSlugs };
}
