/** Removes this goal's disposable worktrees and merge scratch under every registered repo. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { git } from "../../core/git/exec.js";
import { derive } from "../derive.js";
import { reapGateProcesses } from "../gates.js";
import type { GoalPaths, KernelRuntime, TaskStatus } from "../types.js";
import { goalName, mergeScratchPath, taskBranchPrefix } from "./names.js";

interface WorktreeEntry {
  path: string;
  branch?: string;
  detached: boolean;
}

function field(block: string, key: string): string | undefined {
  const prefix = `${key} `;
  const line = block
    .split("\n")
    .find((candidate) => candidate.startsWith(prefix));
  return line?.slice(prefix.length);
}

function parseWorktreeEntries(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of output.split("\n\n")) {
    const wt = field(block, "worktree");
    if (!wt) continue;
    entries.push({
      path: wt,
      branch: field(block, "branch"),
      detached: block.split("\n").includes("detached"),
    });
  }
  return entries;
}

/** Statuses whose worktree no longer carries work the factory needs. */
const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "merged",
  "finished",
  "cancelled",
]);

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

type SweepState = {
  tasks: ReturnType<typeof derive>["tasks"];
  goal: ReturnType<typeof derive>["goal"];
};

/**
 * Sweeps one repo: its task worktrees of terminal tasks and, for the manifest
 * repo, the merge, baseline and tester scratch. Returns the absolute paths
 * removed.
 */
async function sweepRepo(
  repo: Repo,
  paths: GoalPaths,
  state: SweepState,
  branchPrefix: string,
  scratch: string,
  scratchNames: ReadonlySet<string>,
): Promise<string[]> {
  const root = canonicalPath(paths.repoRoot);
  const checkout = canonicalPath(paths.goalCheckout);
  const listing = await git(paths.repoRoot, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  const removed: string[] = [];

  for (const entry of parseWorktreeEntries(listing.stdout)) {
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

  if (removed.length > 0) {
    await git(paths.repoRoot, ["worktree", "prune"], { allowFail: true });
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
export async function sweepWorktrees(
  runtime: Pick<
    KernelRuntime,
    "paths" | "configs" | "repo" | "repos" | "repoPaths" | "store"
  >,
): Promise<string[]> {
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
  const branchPrefix = `refs/heads/${taskBranchPrefix(runtime)}`;
  const removed: string[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    const repo = runtime.repos[index] ?? runtime.repo;
    // Only the manifest repo owns the merge, baseline and tester scratch.
    const scratchForRepo = index === 0 ? scratch : "";
    removed.push(
      ...(await sweepRepo(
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
