/** The repo-xml backend's task trees: one worktree per repo under a combined parent. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import { parseWorktreeEntries } from "../../core/git/status.js";
import { repoTarget, resolveLayoutFile } from "../config/load.js";
import { resolveRepoManifest } from "../config/manifest.js";
import { repositoryId } from "../config/paths.js";
import { reapGateProcesses } from "../gates.js";
import type {
  GoalPaths,
  TaskFile,
  TaskTree,
  TaskTreeContext,
  TaskTreeRepo,
} from "../types.js";
import {
  repoTaskWorktreePath,
  taskBranchName,
  taskBranchPrefix,
  taskWorktreesRoot,
} from "../worktree/names.js";

/** The primary repo's goal paths; the repo set contract keeps it first. */
function primary(ctx: TaskTreeContext): GoalPaths {
  return ctx.repoPaths[0]!;
}

/** The task branch the kernel names for every repo of a task. */
function branchFor(ctx: TaskTreeContext, slug: string): string {
  return taskBranchName({ paths: primary(ctx) }, slug);
}

/** Each repo's name in the backend's layout, keyed by its canonical root. */
function repoNames(ctx: TaskTreeContext): ReadonlyMap<string, string> {
  const selection = ctx.config.gitBackEnd;
  if (selection === undefined || selection === "git") return new Map();
  const target = ctx.target ?? repoTarget(primary(ctx).repoRoot);
  const manifest = resolveRepoManifest(
    resolveLayoutFile(target, selection.layout),
    target,
  );
  return new Map(
    manifest.projects.map((project) => [
      canonicalPath(project.root),
      project.name,
    ]),
  );
}

function repoName(
  names: ReadonlyMap<string, string>,
  repoRoot: string,
): string {
  return names.get(canonicalPath(repoRoot)) ?? repositoryId(repoRoot);
}

/** `git worktree list` paths of one repo, canonical. */
async function registeredWorktreePaths(
  repoRoot: string,
): Promise<ReadonlySet<string>> {
  const listing = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  return new Set(
    parseWorktreeEntries(listing.stdout).map((entry) =>
      canonicalPath(entry.path),
    ),
  );
}

async function hasBranch(repoRoot: string, branch: string): Promise<boolean> {
  const res = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { allowFail: true },
  );
  return res.code === 0;
}

/** Removes a task worktree, keeping its branch; a missing one is a no-op. */
async function removeTreeRepo(
  ctx: TaskTreeContext,
  index: number,
  wt: string,
): Promise<void> {
  const paths = ctx.repoPaths[index]!;
  await reapGateProcesses(wt);
  await ctx.repos[index]!.writeLock.runExclusive(async () => {
    await git(paths.repoRoot, ["worktree", "remove", "--force", wt], {
      allowFail: true,
    });
  });
  if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
  // Prune after the fs.rm fallback, which can orphan the registration.
  await pruneTreeWorktrees(paths.repoRoot);
}

/** Prunes stale worktree registrations in one repo after a tree removal. */
async function pruneTreeWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"], { allowFail: true });
}

/**
 * Attaches each repo's worktree to the task branch the kernel created. A repo
 * whose branch is absent (the kernel could not create it at a missing start
 * point) gets no tree; the kernel reports that repo itself.
 */
export async function createRepoXmlTaskTree(
  ctx: TaskTreeContext,
  task: TaskFile,
): Promise<TaskTree> {
  const root = primary(ctx);
  const branch = branchFor(ctx, task.slug);
  const names = repoNames(ctx);
  const repos: TaskTreeRepo[] = [];
  for (const [index, paths] of ctx.repoPaths.entries()) {
    if (!(await hasBranch(paths.repoRoot, branch))) continue;
    const wt = repoTaskWorktreePath(
      {
        paths: root,
        repoPaths: ctx.repoPaths,
        ...(ctx.target ? { target: ctx.target } : {}),
      },
      task.slug,
      paths,
    );
    let created = false;
    // Registration alone never proves the tree exists.
    const isRegistered = (await registeredWorktreePaths(paths.repoRoot)).has(
      canonicalPath(wt),
    );
    if (!isRegistered || !fs.existsSync(wt)) {
      if (fs.existsSync(wt)) {
        await reapGateProcesses(wt);
        fs.rmSync(wt, { recursive: true, force: true });
      }
      fs.mkdirSync(path.dirname(wt), { recursive: true });
      await ctx.repos[index]!.writeLock.runExclusive(async () => {
        await pruneTreeWorktrees(paths.repoRoot);
        await git(paths.repoRoot, ["worktree", "add", wt, branch]);
      });
      created = true;
    }
    repos.push({
      name: repoName(names, paths.repoRoot),
      repoRoot: paths.repoRoot,
      path: wt,
      branch,
      created,
    });
  }
  return {
    slug: task.slug,
    root: taskWorktreesRoot({ paths: root }, task.slug),
    repos,
  };
}

/**
 * Lists every task worktree of this goal in every repo, grouped by task. The
 * goal's task branch prefix scopes the result; the repo root and goal checkout
 * are never a task tree even if their branch names one.
 */
export async function listRepoXmlTaskTrees(
  ctx: TaskTreeContext,
): Promise<readonly TaskTree[]> {
  const root = primary(ctx);
  const prefix = `refs/heads/${taskBranchPrefix({ paths: root })}`;
  const names = repoNames(ctx);
  const trees = new Map<string, Map<number, TaskTreeRepo>>();
  for (const [index, paths] of ctx.repoPaths.entries()) {
    const protectedPaths = new Set([
      canonicalPath(paths.repoRoot),
      canonicalPath(paths.goalCheckout),
    ]);
    const listing = await git(paths.repoRoot, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    for (const entry of parseWorktreeEntries(listing.stdout)) {
      if (entry.branch === undefined || !entry.branch.startsWith(prefix))
        continue;
      if (protectedPaths.has(canonicalPath(entry.path))) continue;
      const slug = entry.branch.slice(prefix.length);
      const repos = trees.get(slug) ?? new Map<number, TaskTreeRepo>();
      repos.set(index, {
        name: repoName(names, paths.repoRoot),
        repoRoot: paths.repoRoot,
        path: entry.path,
        branch: entry.branch.slice("refs/heads/".length),
      });
      trees.set(slug, repos);
    }
  }
  return [...trees.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([slug, repos]) => ({
      slug,
      root: taskWorktreesRoot({ paths: root }, slug),
      repos: [...repos.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, entry]) => entry),
    }));
}

/** Removes every repo's worktree of one task, keeping the task branches. */
export async function removeRepoXmlTaskTree(
  ctx: TaskTreeContext,
  task: Pick<TaskFile, "slug">,
): Promise<void> {
  const branch = `refs/heads/${branchFor(ctx, task.slug)}`;
  for (const [index, paths] of ctx.repoPaths.entries()) {
    const protectedPaths = new Set([
      canonicalPath(paths.repoRoot),
      canonicalPath(paths.goalCheckout),
    ]);
    const listing = await git(paths.repoRoot, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    const doomed = parseWorktreeEntries(listing.stdout)
      .filter((entry) => entry.branch === branch)
      .map((entry) => entry.path)
      .filter((wt) => !protectedPaths.has(canonicalPath(wt)));
    if (doomed.length === 0) continue;
    for (const wt of doomed) await removeTreeRepo(ctx, index, wt);
  }
}
