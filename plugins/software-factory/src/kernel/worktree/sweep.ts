/** Removes this goal's disposable worktrees and merge scratch under every registered repo. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { git } from "../../core/git/exec.js";
import { parseWorktreeEntries } from "../../core/git/status.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import { derive } from "../derive.js";
import { reapGateProcesses } from "../gates.js";
import type { GoalPaths, KernelRuntime, TaskStatus } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import type { TaskTreeSeam } from "./types.js";
import { baselineScratchPath } from "../baseline-reuse.js";
import {
  goalName,
  mergeScratchPath,
  taskBranchPrefix,
  testerScratchRoot,
} from "./names.js";

/** Statuses whose worktree no longer carries work the factory needs. */
const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "merged",
  "finished",
  "cancelled",
]);

type SweepRuntime = Pick<
  KernelRuntime,
  "paths" | "configs" | "repo" | "repos" | "repoPaths" | "store"
> &
  Partial<Pick<KernelRuntime, "target">>;

type SweepState = {
  tasks: ReturnType<typeof derive>["tasks"];
  goal: ReturnType<typeof derive>["goal"];
};

/**
 * A worktree with uncommitted work is not swept; an unreadable one is treated
 * the same way, so a status probe never turns into a deletion.
 */
export async function hasUncommittedWork(wt: string): Promise<boolean> {
  const status = await git(
    wt,
    ["status", "--porcelain", "--untracked-files=normal"],
    { allowFail: true },
  );
  return status.code !== 0 || status.stdout.trim() !== "";
}

export async function removeWorktree(
  repo: Repo,
  repoRoot: string,
  wt: string,
): Promise<void> {
  await reapGateProcesses(wt);
  await repo.writeLock.runExclusive(async () => {
    await git(repoRoot, ["worktree", "remove", "--force", wt], {
      allowFail: true,
    });
  });
  if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
}

function isProtected(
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

function taskSlug(entry: WorktreeEntry, prefix: string): string | undefined {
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
    await removeWorktree(repo, paths.repoRoot, resolved);
    removed.push(resolved);
  }
  if (removed.length > 0) await pruneSweptWorktrees(paths.repoRoot);
  return removed;
}

/**
 * Sweeps one plain one-repo project: its task worktrees of terminal tasks and
 * its merge, baseline and tester scratch. Returns the absolute paths removed.
 */
async function sweepSingleRepo(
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
      await removeWorktree(repo, paths.repoRoot, resolved);
      removed.push(resolved);
      continue;
    }
    const slug = taskSlug(entry, branchPrefix);
    if (slug === undefined) continue;
    const status = state.tasks[slug]?.status;
    if (status === undefined || !TERMINAL.has(status)) continue;
    if (await hasUncommittedWork(resolved)) continue;
    await removeWorktree(repo, paths.repoRoot, resolved);
    removed.push(resolved);
  }

  if (removed.length > 0) await pruneSweptWorktrees(paths.repoRoot);
  return removed;
}

/**
 * Sweeps a backend-owned repo set: the backend lists every task tree, the
 * kernel's policy keeps a tree whose task is live or dirty, and the backend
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
        repo,
        paths,
        scratchSetFor(runtime, index, paths, state),
      )),
    );
  }
  for (const tree of await seam.backend.listTaskTrees(seam.ctx)) {
    const status = state.tasks[tree.slug]?.status;
    if (status === undefined || !TERMINAL.has(status)) continue;
    let dirty = false;
    for (const entry of tree.repos) {
      if (await hasUncommittedWork(entry.path)) {
        dirty = true;
        break;
      }
    }
    if (dirty) continue;
    await seam.backend.removeTaskTree(seam.ctx, { slug: tree.slug });
    removed.push(...tree.repos.map((entry) => canonicalPath(entry.path)));
  }
  return removed;
}

/**
 * Sweeps this goal's disposable worktrees wherever git has them registered, in
 * every repo of the project: task worktrees of merged, finished or cancelled
 * tasks, the manifest-only merge scratch, and (once the goal is not active)
 * each repo's baseline and tester scratch. Parked and unmerged tasks keep
 * theirs, as does a terminal task whose tree has uncommitted work, and another
 * goal's worktree is never ours to remove. Returns the absolute paths removed.
 */
export async function sweepWorktrees(runtime: SweepRuntime): Promise<string[]> {
  const state: SweepState = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  const seam = taskTreeSeam(runtime);
  if (seam) {
    return sweepBackendWorktrees(runtime, state, seam);
  }
  const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    removed.push(
      ...(await sweepSingleRepo(
        repo,
        paths,
        state,
        branchPrefix,
        scratchSetFor(runtime, index, paths, state),
      )),
    );
  }
  return removed;
}
