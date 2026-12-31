/** Removes this goal's disposable worktrees, merge scratch and retired launch folders under every registered repo. */

import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import type { Repo } from "../../core/git/repo.js";
import { parseWorktreeEntries } from "../../core/git/status.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import { baselineScratchPath } from "../baseline-reuse.js";
import { derive } from "../derive.js";
import { devCicdGateCatalog } from "../dev-cicd-gates.js";
import type { GoalPaths } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import { reclaimLaunchFolders } from "./folder-reclaim.js";
import {
  goalHeadScratchRoot,
  goalName,
  mergeScratchPath,
  taskBranchPrefix,
  testerScratchRoot,
} from "./names.js";
import {
  noteRemovalSuccess,
  reportRemovalFailure,
  TERMINAL,
} from "./reclaim-state.js";
import { removeWorktree } from "./remove.js";
import type { SweepRuntime, SweepState, TaskTreeSeam } from "./types.js";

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
 * alone; while the goal runs the baseline, tester, and goal-head worktrees
 * are setup caches, and once it is over each repo's flat baseline, the tester
 * tree (nested or the old single scratch), and the goal-head scratch go.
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
    roots.push(canonicalPath(goalHeadScratchRoot(runtime)));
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
  skipSlugs: ReadonlySet<string>,
): Promise<string[]> {
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const removed: string[] = [];
  for (const entry of await listWorktrees(paths.repoRoot)) {
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    const isScratchEntry = isScratch(entry, resolved, scratch);
    const slug = isScratchEntry ? undefined : taskSlug(entry, branchPrefix);
    if (!isScratchEntry) {
      if (slug === undefined || skipSlugs.has(slug)) continue;
      const status = state.tasks[slug]?.status;
      if (status === undefined || !TERMINAL.has(status)) continue;
    }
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
  skipSlugs: ReadonlySet<string>,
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
    if (skipSlugs.has(tree.slug)) continue;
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
 * Sweeps this goal's disposable worktrees and retired launch folders across
 * every repo: terminal tasks, merge scratch, and (once inactive) baseline and
 * tester scratch. Parked/unmerged tasks and other goals stay.
 */
export async function sweepWorktrees(runtime: SweepRuntime): Promise<string[]> {
  const state = await deriveSweepState(runtime);
  const { failedSlugs } = reclaimLaunchFolders(runtime, state);
  const seam = taskTreeSeam(runtime);
  if (seam) {
    return sweepBackendWorktrees(runtime, state, seam, failedSlugs);
  }
  const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    const scratch = scratchSetFor(runtime, index, paths, state);
    const args = [runtime, repo, paths, state, branchPrefix, scratch] as const;
    removed.push(...(await sweepSingleRepo(...args, failedSlugs)));
  }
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
      devCicdGateCatalog(runtime),
    ),
    records,
  };
}
