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
import { goalName, mergeScratchPath, taskBranchPrefix } from "./names.js";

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
async function hasUncommittedWork(wt: string): Promise<boolean> {
  const status = await git(
    wt,
    ["status", "--porcelain", "--untracked-files=normal"],
    { allowFail: true },
  );
  return status.code !== 0 || status.stdout.trim() !== "";
}

async function removeWorktree(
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

function isScratch(
  entry: WorktreeEntry,
  wt: string,
  scratch: string,
  names: ReadonlySet<string>,
): boolean {
  return (
    wt === scratch || (entry.detached === true && names.has(path.basename(wt)))
  );
}

function taskSlug(entry: WorktreeEntry, prefix: string): string | undefined {
  return entry.branch?.startsWith(prefix)
    ? entry.branch.slice(prefix.length)
    : undefined;
}

async function listWorktrees(repoRoot: string): Promise<WorktreeEntry[]> {
  const listing = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  return parseWorktreeEntries(listing.stdout);
}

async function pruneSweptWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"], { allowFail: true });
}

/**
 * Sweeps one repo's merge, baseline and tester scratch. Only the manifest repo
 * owns them, so its caller passes the scratch path; the others pass "".
 * Returns the absolute paths removed.
 */
async function sweepScratch(
  repo: Repo,
  paths: GoalPaths,
  scratch: string,
  scratchNames: ReadonlySet<string>,
): Promise<string[]> {
  if (scratch === "") return [];
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const removed: string[] = [];
  for (const entry of await listWorktrees(paths.repoRoot)) {
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    if (!isScratch(entry, resolved, scratch, scratchNames)) continue;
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
  scratch: string,
  scratchNames: ReadonlySet<string>,
): Promise<string[]> {
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const removed: string[] = [];

  for (const entry of await listWorktrees(paths.repoRoot)) {
    const resolved = canonicalPath(entry.path);
    if (isProtected(resolved, root, checkout)) continue;
    if (scratch !== "" && isScratch(entry, resolved, scratch, scratchNames)) {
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
  scratch: string,
  scratchNames: ReadonlySet<string>,
): Promise<string[]> {
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    removed.push(
      ...(await sweepScratch(
        repo,
        paths,
        index === 0 ? scratch : "",
        scratchNames,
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
 * tasks and the manifest repo's merge, baseline and tester scratch. Parked and
 * unmerged tasks keep theirs, as does a terminal task whose tree has
 * uncommitted work, and another goal's worktree is never ours to remove.
 * Returns the absolute paths removed.
 */
export async function sweepWorktrees(runtime: SweepRuntime): Promise<string[]> {
  const state: SweepState = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  // The baseline and tester worktrees are setup caches while the goal runs;
  // a finished goal has no next run to speed up.
  const scratchNames = new Set([`${goalName(runtime)}-merge`]);
  if (state.goal !== "active") {
    scratchNames.add(`${goalName(runtime)}-baseline`);
    scratchNames.add(`${goalName(runtime)}-tester`);
  }
  const scratch = canonicalPath(mergeScratchPath(runtime));
  const seam = taskTreeSeam(runtime);
  if (seam) {
    return sweepBackendWorktrees(runtime, state, seam, scratch, scratchNames);
  }
  const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    // Only the manifest repo owns the merge, baseline and tester scratch.
    const scratchForRepo = index === 0 ? scratch : "";
    removed.push(
      ...(await sweepSingleRepo(
        repo,
        paths,
        state,
        branchPrefix,
        scratchForRepo,
        scratchNames,
      )),
    );
  }
  return removed;
}
