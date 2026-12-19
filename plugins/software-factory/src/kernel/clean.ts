/** Removes a goal's disposable worktrees, atomic-write leftovers and old session runs. */

import fs from "node:fs";
import path from "node:path";
import { acquireRunLock } from "../cli/lock.js";
import { isENOENT } from "../core/fs.js";
import { Repo } from "../core/git/repo.js";
import type { CleanResult } from "./clean-types.js";
import {
  loadConfigs,
  resolveGoalRepos,
  resolveLaunchTarget,
} from "./config.js";
import { reapTakeoverBackstop } from "./launch-setup.js";
import { pruneLaunchSessions } from "./sessions.js";
import { createArtifactStore } from "./store-backend.js";
import { removeMergeScratches } from "./worktree/checkout.js";
import { sweepWorktrees } from "./worktree/sweep.js";
import { removeLandedGoalWorktrees } from "./worktree/goal-cleanup.js";

/** The names the kernel's atomic writers leave behind; the store never commits them. */
function isTempName(name: string): boolean {
  return (
    name === ".tmp" ||
    name.endsWith(".tmp") ||
    /\.tmp\.\d+(?:\.\d+)?\.[a-z0-9]+$/i.test(name)
  );
}

/** Removes temp files and temp directories below the goal, relative names returned. */
async function removeTempArtifacts(
  goalDir: string,
  rel = "",
): Promise<string[]> {
  const dir = rel ? path.join(goalDir, rel) : goalDir;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isENOENT(err)) return [];
    throw err;
  }
  const removed: string[] = [];
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (isTempName(entry.name)) {
      await fs.promises.rm(full, { recursive: true, force: true });
      removed.push(child);
    } else if (entry.isDirectory()) {
      removed.push(...(await removeTempArtifacts(goalDir, child)));
    }
  }
  return removed;
}

/**
 * Cleans one goal: the merge scratches, task worktrees of terminal tasks,
 * landed-goal checkouts, temp files the atomic writers left, and session runs
 * past `keepRuns`. The goal lock refuses while a launch runs; no unmerged or
 * dirty worktree is touched. Prior-launch recovery must complete before any
 * destructive step; an unreadable ledger or unavailable required snapshot
 * releases the claim and throws the visible cause for the next claim to retry.
 */
export async function cleanGoal(
  repo: string,
  goal: string,
  runConfigPath?: string,
): Promise<CleanResult> {
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, { runConfigPath });
  const { paths, repoPaths } = resolveGoalRepos(configs, target, goal);
  if (!fs.existsSync(paths.goalDir)) {
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  }
  const lock = acquireRunLock(target.root, `goal-${goal}`, {
    runtimeDir: path.join(paths.worktreeRoot, ".factory-runtime"),
  });
  if (!lock) {
    throw new Error(`goal "${goal}" is already running in another process`);
  }
  if (lock.tookOver) {
    try {
      await reapTakeoverBackstop(lock.previousLaunchId);
    } catch (err) {
      lock.releasePreservingPrior();
      throw err;
    }
  }
  try {
    const store = createArtifactStore(paths, configs.process.taskTypes);
    const repos = repoPaths.map(
      (repoPath) =>
        new Repo({
          mainRoot: repoPath.repoRoot,
          worktreeRoot: repoPath.worktreeRoot,
          identity: configs.repo.identity,
        }),
    );
    const runtime = {
      target,
      paths,
      repoPaths,
      configs,
      repo: repos[0]!,
      repos,
      store,
    };
    const scratches = await removeMergeScratches(runtime);
    const worktrees = await sweepWorktrees(runtime);
    const landed = await removeLandedGoalWorktrees(runtime, goal);
    const tempFiles = (await removeTempArtifacts(paths.goalDir)).sort();
    const sessionRuns = await pruneLaunchSessions(
      paths.sessionsDir,
      goal,
      configs.run.sessions.keepRuns,
    );
    return {
      goalDir: paths.goalDir,
      worktrees: [...scratches, ...worktrees, ...landed.removed],
      keptWorktrees: landed.kept,
      tempFiles,
      sessionRuns,
    };
  } finally {
    lock.release();
  }
}
