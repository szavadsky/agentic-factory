/** Removes this goal's disposable worktrees, merge scratch and retired launch folders under every registered repo. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import { removeTreeSync } from "../../core/fs-retry.js";
import { git } from "../../core/git/exec.js";
import type { Repo } from "../../core/git/repo.js";
import { parseWorktreeEntries } from "../../core/git/status.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import type { LockingProcess } from "../../core/os/types.js";
import { errorMessage } from "../../core/text.js";
import { baselineScratchPath } from "../baseline-reuse.js";
import { derive } from "../derive.js";
import { reapGateProcesses } from "../gates.js";
import type { GoalPaths, TaskStatus } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import { reclaimLaunchFolders } from "./folder-reclaim.js";
import {
  goalName,
  mergeScratchPath,
  taskBranchPrefix,
  testerScratchRoot,
} from "./names.js";
import type { SweepRuntime, SweepState, TaskTreeSeam } from "./types.js";

/** Statuses whose worktree no longer carries work the factory needs. */
export const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "merged",
  "finished",
  "cancelled",
]);

/**
 * Failed removals are reported once per launch and retried at the next
 * terminal fact (reclaimTaskTree) or the next launch sweep.
 */
type ReclaimState = {
  reported: Set<string>;
  failed: Set<string>;
  holders: Map<string, string>;
};

const reclaimStates = new WeakMap<object, ReclaimState>();

export function reclaimStateFor(runtime: SweepRuntime): ReclaimState {
  let state = reclaimStates.get(runtime);
  if (state === undefined) {
    state = {
      reported: new Set<string>(),
      failed: new Set<string>(),
      holders: new Map<string, string>(),
    };
    reclaimStates.set(runtime, state);
  }
  return state;
}

function describeLockingProcess(holder: LockingProcess): string {
  return `pid ${holder.pid}${holder.appName ? ` (${holder.appName})` : ""} holding ${holder.lockedPath}`;
}

function formatHolders(holders: readonly LockingProcess[]): string {
  if (holders.length === 0) return "no holder could be identified";
  return holders.map(describeLockingProcess).join(", ");
}

/** A worktree tree still stands because a live process is holding files in it. */
export class WorktreeRemovalLockedError extends Error {
  readonly wt: string;
  readonly holders: readonly LockingProcess[];

  constructor(wt: string, holders: readonly LockingProcess[], cause?: unknown) {
    const holderText = formatHolders(holders);
    const causeMessage =
      cause === undefined || cause === null ? "" : `: ${errorMessage(cause)}`;
    super(
      holders.length === 0
        ? `could not remove worktree ${wt}: ${holderText}${causeMessage}`
        : `could not remove worktree ${wt}: locked by ${holderText}${causeMessage}`,
      { cause },
    );
    this.name = "WorktreeRemovalLockedError";
    this.wt = wt;
    this.holders = holders;
  }

  holderText(): string {
    return formatHolders(this.holders);
  }
}

export function reportRemovalFailure(
  runtime: SweepRuntime,
  key: string,
  slug: string | undefined,
  err: unknown,
  kind: "worktree" | "launch folder" = "worktree",
): void {
  const state = reclaimStateFor(runtime);
  if (slug !== undefined) state.failed.add(slug);
  if (err instanceof WorktreeRemovalLockedError) {
    state.holders.set(key, err.holderText());
  }
  if (state.reported.has(key)) return;
  state.reported.add(key);
  logger.warn(
    `[factory] reclaim: could not remove ${kind} ${key}: ${errorMessage(err)}; will retry at the next terminal fact or launch`,
  );
}

export function noteRemovalSuccess(
  runtime: SweepRuntime,
  key: string,
  slug?: string,
  kind: "worktree" | "launch folder" = "worktree",
): void {
  const state = reclaimStateFor(runtime);
  state.reported.delete(key);
  state.holders.delete(key);
  if (slug !== undefined) state.failed.delete(slug);
  logger.info(`[factory] reclaim: removed ${kind} ${key}`);
}

/** Files left in a worktree tree, capped so a huge tree stays cheap to scan. */
function remainingFiles(wt: string): string[] {
  const files: string[] = [];
  const stack: string[] = [wt];
  while (stack.length > 0 && files.length < 512) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= 512) break;
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else {
        files.push(entryPath);
      }
    }
  }
  return files;
}

/** The processes holding files in `wt`, if the host OS can identify them. */
function worktreeLockedError(
  wt: string,
  cause: unknown,
): WorktreeRemovalLockedError {
  let holders: LockingProcess[] = [];
  try {
    holders = hostOs().lockingProcesses?.([wt, ...remainingFiles(wt)]) ?? [];
  } catch {
    holders = [];
  }
  return new WorktreeRemovalLockedError(wt, holders, cause);
}

/**
 * One removal attempt: git first, then a best-effort rm of whatever git
 * left behind. Returns the rm failure, if any, so the caller can report
 * what actually kept the tree standing.
 */
async function deleteWorktreeTree(
  wt: string,
  gitRemove: () => Promise<unknown>,
  attempts?: number,
): Promise<unknown> {
  await gitRemove();
  if (!fs.existsSync(wt)) return undefined;
  try {
    removeTreeSync(wt, attempts);
    return undefined;
  } catch (err) {
    return err;
  }
}

/**
 * Removes a worktree tree, reaping gate processes with a forced scan and
 * retrying once when the first attempt leaves the tree standing (a gate
 * process found only by scanning may be holding its files). If the tree
 * still stands, throws a WorktreeRemovalLockedError naming the holders.
 */
async function removeTreeWithRetry(
  wt: string,
  gitRemove: () => Promise<unknown>,
): Promise<void> {
  let failure = await deleteWorktreeTree(wt, gitRemove, 1);
  if (!fs.existsSync(wt)) return;
  try {
    await reapGateProcesses(wt, { forceScan: true });
  } catch (err) {
    failure ??= err;
  }
  failure = (await deleteWorktreeTree(wt, gitRemove)) ?? failure;
  if (fs.existsSync(wt)) {
    failure ??= new Error(`worktree tree still exists at ${wt}`);
    throw worktreeLockedError(wt, failure);
  }
}

export async function removeWorktree(
  repo: Repo,
  repoRoot: string,
  wt: string,
): Promise<void> {
  await reapGateProcesses(wt, { forceScan: true });
  await removeTreeWithRetry(wt, async () => {
    await repo.writeLock.runExclusive(async () => {
      await git(repoRoot, ["worktree", "remove", "--force", wt], {
        allowFail: true,
      });
    });
  });
  // The fs.rm fallback can orphan `.git/worktrees` metadata when
  // `git worktree remove` refused; prune clears registrations whose tree
  // is gone, so no caller needs a batch prune after this removal.
  await pruneSweptWorktrees(repoRoot);
}

export async function tryRemoveWorktree(
  runtime: SweepRuntime,
  repo: Repo,
  repoRoot: string,
  wt: string,
  slug?: string,
): Promise<boolean> {
  try {
    await removeWorktree(repo, repoRoot, wt);
    noteRemovalSuccess(runtime, wt, slug);
    return true;
  } catch (err) {
    reportRemovalFailure(runtime, wt, slug, err);
    return false;
  }
}

export function isProtected(
  wt: string,
  repoRoot: string,
  goalCheckout: string,
): boolean {
  return wt === repoRoot || wt === goalCheckout;
}

/**
 * One repo's disposable scratch, classified by location: exact worktree paths,
 * directory roots whose every worktree is scratch, and, for the manifest repo
 * only, detached worktrees named like the goal's scratch (the old layouts).
 */
type ScratchSet = {
  paths: ReadonlySet<string>;
  roots: readonly string[];
  names: ReadonlySet<string>;
};

export function isUnder(wt: string, root: string): boolean {
  const rel = path.relative(root, wt);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isScratch(
  entry: WorktreeEntry,
  wt: string,
  scratch: ScratchSet,
): boolean {
  return (
    scratch.paths.has(wt) ||
    scratch.roots.some((root) => isUnder(wt, root)) ||
    (entry.detached === true && scratch.names.has(path.basename(wt)))
  );
}

/**
 * The scratch one repo owns. The merge scratch belongs to the manifest repo
 * alone; while the goal runs the baseline and tester worktrees are setup
 * caches, and once it is over each repo's flat baseline and the tester tree
 * (nested or the old single scratch) go.
 */
function scratchSetFor(
  runtime: SweepRuntime,
  index: number,
  paths: GoalPaths,
  state: SweepState,
): ScratchSet {
  const finished = state.goal !== "active";
  const goal = goalName(runtime);
  const owned = new Set<string>();
  const names = new Set<string>();
  const roots: string[] = [];
  if (index === 0) {
    owned.add(canonicalPath(mergeScratchPath(runtime)));
    names.add(`${goal}-merge`);
  }
  if (finished) {
    owned.add(
      canonicalPath(
        baselineScratchPath(
          runtime.configs,
          paths.repoRoot,
          runtime.paths.goalDir,
          paths.goalCheckout,
        ),
      ),
    );
    roots.push(canonicalPath(testerScratchRoot(runtime)));
    if (index === 0) {
      names.add(`${goal}-baseline`);
      names.add(`${goal}-tester`);
    }
  }
  return { paths: owned, roots, names };
}

export function taskSlug(
  entry: WorktreeEntry,
  prefix: string,
): string | undefined {
  return entry.branch?.startsWith(prefix)
    ? entry.branch.slice(prefix.length)
    : undefined;
}

export async function listWorktrees(
  repoRoot: string,
): Promise<WorktreeEntry[]> {
  const listing = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  return parseWorktreeEntries(listing.stdout);
}

export async function pruneSweptWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"], { allowFail: true });
}

/** Sweeps one repo's scratch set. Returns the absolute paths removed. */
async function sweepScratch(
  runtime: SweepRuntime,
  repo: Repo,
  paths: GoalPaths,
  scratch: ScratchSet,
): Promise<string[]> {
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const removed: string[] = [];
  for (const entry of await listWorktrees(paths.repoRoot)) {
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    if (!isScratch(entry, resolved, scratch)) continue;
    if (await tryRemoveWorktree(runtime, repo, paths.repoRoot, resolved)) {
      removed.push(resolved);
    }
  }
  return removed;
}

/**
 * Sweeps one plain one-repo project: its task worktrees of terminal tasks and
 * its merge, baseline and tester scratch. Returns the absolute paths removed.
 */
async function sweepSingleRepo(
  runtime: SweepRuntime,
  repo: Repo,
  paths: GoalPaths,
  state: SweepState,
  branchPrefix: string,
  scratch: ScratchSet,
): Promise<string[]> {
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const removed: string[] = [];
  for (const entry of await listWorktrees(paths.repoRoot)) {
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    if (isScratch(entry, resolved, scratch)) {
      if (await tryRemoveWorktree(runtime, repo, paths.repoRoot, resolved)) {
        removed.push(resolved);
      }
      continue;
    }
    const slug = taskSlug(entry, branchPrefix);
    if (slug === undefined) continue;
    const status = state.tasks[slug]?.status;
    if (status === undefined || !TERMINAL.has(status)) continue;
    if (
      await tryRemoveWorktree(runtime, repo, paths.repoRoot, resolved, slug)
    ) {
      removed.push(resolved);
    }
  }
  return removed;
}

/**
 * Sweeps a backend-owned repo set: the backend lists every task tree, the
 * kernel's policy keeps a tree whose task is live, and the backend
 * removes the rest (keeping their branches).
 */
async function sweepBackendWorktrees(
  runtime: SweepRuntime,
  state: SweepState,
  seam: TaskTreeSeam,
): Promise<string[]> {
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    removed.push(
      ...(await sweepScratch(
        runtime,
        repo,
        paths,
        scratchSetFor(runtime, index, paths, state),
      )),
    );
  }
  for (const tree of await seam.backend.listTaskTrees(seam.ctx)) {
    const status = state.tasks[tree.slug]?.status;
    if (status === undefined || !TERMINAL.has(status)) continue;
    try {
      await seam.backend.removeTaskTree(seam.ctx, { slug: tree.slug });
      noteRemovalSuccess(runtime, tree.slug, tree.slug);
      removed.push(...tree.repos.map((entry) => canonicalPath(entry.path)));
    } catch (err) {
      reportRemovalFailure(runtime, tree.slug, tree.slug, err);
    }
  }
  return removed;
}

/**
 * Sweeps this goal's disposable worktrees wherever git has them registered, in
 * every repo of the project: task worktrees of merged, finished or cancelled
 * tasks, the manifest-only merge scratch, and (once the goal is not active)
 * each repo's baseline and tester scratch. Also reclaims retired launch
 * folders: terminal tasks with no open turn, and goal-level roles once the goal
 * is done. Parked and unmerged tasks keep their worktrees and folders, and
 * another goal's worktree or folder is never ours to remove. Returns the
 * absolute worktree paths removed.
 */
export async function sweepWorktrees(runtime: SweepRuntime): Promise<string[]> {
  const state = await deriveSweepState(runtime);
  const seam = taskTreeSeam(runtime);
  const removed: string[] = [];
  if (seam) {
    removed.push(...(await sweepBackendWorktrees(runtime, state, seam)));
  } else {
    const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
    for (const [index, paths] of runtime.repoPaths.entries()) {
      const repo = runtime.repos[index] ?? runtime.repo;
      const scratch = scratchSetFor(runtime, index, paths, state);
      removed.push(
        ...(await sweepSingleRepo(
          runtime,
          repo,
          paths,
          state,
          branchPrefix,
          scratch,
        )),
      );
    }
  }
  reclaimLaunchFolders(runtime, state);
  return removed;
}

export async function deriveSweepState(
  runtime: SweepRuntime,
): Promise<SweepState> {
  const records = await runtime.store.listRecords();
  return {
    ...derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
      runtime,
    ),
    records,
  };
}

export async function discardCreatedWorktree(
  repoRoot: string,
  wtPath: string,
): Promise<void> {
  await reapGateProcesses(wtPath, { forceScan: true });
  await removeTreeWithRetry(wtPath, async () => {
    await git(repoRoot, ["worktree", "remove", "--force", wtPath], {
      allowFail: true,
    });
  });
  await pruneSweptWorktrees(repoRoot);
}
