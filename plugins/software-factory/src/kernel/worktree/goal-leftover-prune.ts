/** Startup backstop: prunes other landed goals' worktrees and unregistered leftovers. */

import fs from "node:fs";
import path from "node:path";
import { isRunLockFree } from "../../cli/lock.js";
import { canonicalPath } from "../../core/fs.js";
import { removeTreeSync } from "../../core/fs-retry.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import { logger } from "../../core/logger.js";
import { reapGateProcesses } from "../gates.js";
import {
  GOAL_PATTERN,
  goalFromBasename,
  isSheltered,
  protectedRootsFor,
  removeLandedGoalWorktrees,
  repoAt,
  repoEntries,
} from "./goal-cleanup.js";
import { listWorktrees } from "./sweep.js";
import type { CleanupRuntime } from "./types.js";

function listTopGoals(worktreeRoot: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(worktreeRoot, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    const goal = goalFromBasename(entry.name);
    if (goal === undefined) continue;
    const list = found.get(goal) ?? [];
    list.push(path.join(worktreeRoot, entry.name));
    found.set(goal, list);
  }
  return found;
}

function goalHasArtifacts(artifactRoot: string, goal: string): boolean {
  return fs.existsSync(path.join(artifactRoot, goal));
}

function goalIsRunning(runtime: CleanupRuntime, goal: string): boolean {
  return !isRunLockFree(runtime.paths.repoRoot, `goal-${goal}`, {
    runtimeDir: path.join(runtime.paths.worktreeRoot, ".factory-runtime"),
  }).free;
}

/** Every worktree git registers across the runtime's repos. */
async function listRegisteredWorktrees(
  runtime: CleanupRuntime,
): Promise<Set<string>> {
  const registered = new Set<string>();
  for (const [index] of repoEntries(runtime)) {
    const { paths } = repoAt(runtime, index);
    try {
      for (const entry of await listWorktrees(paths.repoRoot))
        registered.add(canonicalPath(entry.path));
    } catch {}
  }
  return registered;
}

/** Top-level goal directories merged across worktree roots. */
function mergeTopGoals(roots: string[]): Map<string, string[]> {
  const tops = new Map<string, string[]>();
  for (const root of roots) {
    for (const [goal, dirs] of listTopGoals(root)) {
      const list = tops.get(goal) ?? [];
      list.push(...dirs);
      tops.set(goal, list);
    }
  }
  return tops;
}

/** A goal named by a worktree's branch or detached directory. */
function goalFromEntry(entry: WorktreeEntry): string | undefined {
  const branch = entry.branch ?? "";
  if (branch.startsWith("refs/heads/factory-task/")) {
    return branch.slice("refs/heads/factory-task/".length).split("/")[0];
  }
  if (branch.startsWith("refs/heads/factory/")) {
    const rest = branch.slice("refs/heads/factory/".length);
    if (!rest.includes("/")) return rest;
    return undefined;
  }
  if (entry.detached === true)
    return goalFromBasename(path.basename(entry.path));
  return undefined;
}

/** Registered worktrees name their goal by branch even without a top dir. */
async function addBranchNamedGoals(
  runtime: CleanupRuntime,
  tops: Map<string, string[]>,
): Promise<void> {
  for (const [index] of repoEntries(runtime)) {
    const { paths } = repoAt(runtime, index);
    let entries: WorktreeEntry[];
    try {
      entries = await listWorktrees(paths.repoRoot);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const goal = goalFromEntry(entry);
      if (goal === undefined || !GOAL_PATTERN.test(goal) || tops.has(goal))
        continue;
      tops.set(goal, []);
    }
  }
}

/** Removes an orphan goal's unregistered directories. */
async function pruneOrphanDirs(
  dirs: string[],
  sheltered: Set<string>,
  registered: Set<string>,
): Promise<string[]> {
  const removed: string[] = [];
  for (const dir of dirs.sort()) {
    const abs = canonicalPath(dir);
    if (isSheltered(sheltered, abs)) continue;
    if (registered.has(abs)) continue;
    if (!fs.existsSync(abs)) continue;
    await reapGateProcesses(abs);
    removeTreeSync(abs);
    logger.info(`pruned leftover worktree: ${abs}`);
    removed.push(abs);
  }
  return removed;
}

/**
 * Startup backstop: removes other landed goals' worktrees and unregistered
 * leftover directories. The current goal, live or queued goals (branch missing
 * or unmerged, artifacts present, or lock held) and every registered worktree
 * of an orphan goal stay. Every removal and every kept tree with its reason is
 * logged; returns the paths removed.
 */
export async function pruneLandedAndLeftoverGoalWorktrees(
  runtime: CleanupRuntime,
): Promise<string[]> {
  const current = path.basename(runtime.paths.goalDir);
  const artifactRoot = path.dirname(runtime.paths.goalDir);
  const roots =
    runtime.repoPaths.length > 0
      ? [...new Set(runtime.repoPaths.map((p) => p.worktreeRoot))]
      : [runtime.paths.worktreeRoot];
  const registered = await listRegisteredWorktrees(runtime);
  const tops = mergeTopGoals(roots);
  await addBranchNamedGoals(runtime, tops);
  const removed: string[] = [];
  const sheltered = protectedRootsFor(runtime, artifactRoot);
  for (const [goal, dirs] of [...tops.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (goal === current) continue;
    if (goalIsRunning(runtime, goal)) continue;
    if (goalHasArtifacts(artifactRoot, goal)) {
      const landed = await removeLandedGoalWorktrees(runtime, goal);
      for (const wt of landed.removed) {
        logger.info(`removed worktree: ${wt}`);
        removed.push(wt);
      }
      for (const kept of landed.kept) {
        logger.info(`kept worktree: ${kept.path} (${kept.reason})`);
      }
      continue;
    }
    removed.push(...(await pruneOrphanDirs(dirs, sheltered, registered)));
  }
  return removed.sort();
}
