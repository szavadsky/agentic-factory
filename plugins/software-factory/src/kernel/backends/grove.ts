/**
 * The grove backend: `gw` task workspaces at the kernel's combined-tree path,
 * and removal that restores the task branches.
 */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import { repoTarget } from "../config/load.js";
import { reapGateProcesses } from "../gates.js";
import type {
  LaunchTarget,
  TaskFile,
  TaskTree,
  TaskTreeContext,
  TaskTreeRepo,
} from "../types.js";
import {
  taskBranchName,
  taskBranchPrefix,
  taskWorktreesRoot,
} from "../worktree/names.js";
import {
  listWorkspaces,
  primaryGoalPaths,
  runGw,
  writeGroveConfig,
} from "./grove-home.js";
import { readLayout } from "./grove-layout.js";
import type { GroveLayout, ListedWorkspace } from "./grove-types.js";

export {
  GROVE_INSTALL_COMMAND,
  GROVE_MIN_VERSION,
  groveMeetsFloor,
  groveVersion,
  resolveGroveRepos,
} from "./grove-layout.js";

/** The declared checkout index a listed source repo names, or undefined. */
function declaredIndex(
  ctx: TaskTreeContext,
  sourceRepo: string,
): number | undefined {
  const wanted = canonicalPath(sourceRepo);
  const index = ctx.repoPaths.findIndex(
    (paths) => canonicalPath(paths.repoRoot) === wanted,
  );
  return index < 0 ? undefined : index;
}

async function taskBranchPresent(
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  const result = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { allowFail: true },
  );
  return result.code === 0;
}

/** Each repo's tip of one branch, for restoring after grove deletes the branch. */
async function branchTips(
  ctx: TaskTreeContext,
  branch: string,
): Promise<readonly (string | undefined)[]> {
  const tips: (string | undefined)[] = [];
  for (const paths of ctx.repoPaths) {
    const result = await git(
      paths.repoRoot,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      { allowFail: true },
    );
    tips.push(result.code === 0 ? result.stdout.trim() : undefined);
  }
  return tips;
}

/** Recreates a branch `gw delete` removed, at the tip recorded before it. */
async function restoreBranchTips(
  ctx: TaskTreeContext,
  branch: string,
  tips: readonly (string | undefined)[],
): Promise<void> {
  for (const [index, tip] of tips.entries()) {
    if (tip === undefined) continue;
    const paths = ctx.repoPaths[index]!;
    await ctx.repos[index]!.writeLock.runExclusive(async () => {
      await git(paths.repoRoot, ["update-ref", `refs/heads/${branch}`, tip]);
    });
  }
}

/** A workspace the kernel may hand grove only when every source repo is this project's. */
function assertDeclaredSources(
  ctx: TaskTreeContext,
  workspace: ListedWorkspace,
): void {
  for (const repo of workspace.repos) {
    if (declaredIndex(ctx, repo.sourceRepo) !== undefined) continue;
    throw new Error(
      `grove workspace "${workspace.name}" uses ${repo.sourceRepo}, which is not a declared checkout; refusing to touch it`,
    );
  }
}

/** Removes the named workspaces, then recreates every branch grove deletes. */
async function deleteWorkspaces(
  ctx: TaskTreeContext,
  home: string,
  names: readonly string[],
): Promise<void> {
  if (names.length === 0) return;
  const listed = await listWorkspaces(home);
  const doomed = listed.filter((workspace) => names.includes(workspace.name));
  if (doomed.length === 0) return;
  for (const workspace of doomed) {
    assertDeclaredSources(ctx, workspace);
    for (const repo of workspace.repos) {
      if (fs.existsSync(repo.path)) await reapGateProcesses(repo.path);
    }
  }
  const branches = [...new Set(doomed.map((workspace) => workspace.branch))];
  const tips = await Promise.all(
    branches.map(async (branch) => ({
      branch,
      tips: await branchTips(ctx, branch),
    })),
  );
  // `gw` before 1.1.18 refuses a record whose directory is gone; an empty
  // placeholder at the recorded path lets the delete clear the record instead
  // of wedging every later sweep.
  const placeholders = [
    ...new Set(
      doomed
        .map((workspace) => workspace.path)
        .filter((dir) => !fs.existsSync(dir)),
    ),
  ];
  for (const dir of placeholders) fs.mkdirSync(dir, { recursive: true });
  try {
    await runGw(home, ["delete", "--stdin", "--yes"], {
      stdin: `${doomed.map((workspace) => workspace.name).join("\n")}\n`,
    });
  } finally {
    try {
      for (const entry of tips)
        await restoreBranchTips(ctx, entry.branch, entry.tips);
    } finally {
      for (const dir of placeholders)
        fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** The task slug a full task branch name carries. */
function branchSlug(ctx: TaskTreeContext, branch: string): string {
  return branch.slice(
    taskBranchPrefix({ paths: primaryGoalPaths(ctx) }).length,
  );
}

/**
 * One workspace as a task tree: every repo must be a declared checkout on the
 * task branch, and the workspace must sit at the kernel's combined-tree path.
 */
function treeFromWorkspace(
  ctx: TaskTreeContext,
  layout: GroveLayout,
  workspace: ListedWorkspace,
  branch: string,
  required: ReadonlySet<number>,
  created: boolean,
): TaskTree {
  const slug = branchSlug(ctx, branch);
  const expectedRoot = taskWorktreesRoot(
    { paths: primaryGoalPaths(ctx) },
    slug,
  );
  if (canonicalPath(workspace.path) !== canonicalPath(expectedRoot)) {
    throw new Error(
      `grove workspace "${workspace.name}" is at ${workspace.path}, not the kernel tree ${expectedRoot}`,
    );
  }
  const nameByRoot = new Map(
    layout.repos.map((repo) => [canonicalPath(repo.root), repo.name]),
  );
  const entries: { index: number; repo: TaskTreeRepo }[] = [];
  const seen = new Set<number>();
  for (const repo of workspace.repos) {
    const index = declaredIndex(ctx, repo.sourceRepo);
    if (index === undefined) {
      throw new Error(
        `grove workspace "${workspace.name}" uses ${repo.sourceRepo}, which is not a declared checkout`,
      );
    }
    const name = nameByRoot.get(canonicalPath(repo.sourceRepo));
    if (name === undefined || name !== repo.repoName) {
      throw new Error(
        `grove workspace "${workspace.name}" names ${repo.sourceRepo} "${repo.repoName}", not the layout's "${name ?? "unknown"}"`,
      );
    }
    if (repo.branch !== branch) {
      throw new Error(
        `grove workspace "${workspace.name}" has ${repo.sourceRepo} on ${repo.branch}, not ${branch}`,
      );
    }
    seen.add(index);
    entries.push({
      index,
      repo: {
        name,
        repoRoot: ctx.repoPaths[index]!.repoRoot,
        path: repo.path,
        branch: repo.branch,
        ...(created ? { created: true } : {}),
      },
    });
  }
  for (const index of required) {
    if (!seen.has(index)) {
      throw new Error(
        `grove workspace "${workspace.name}" has no tree for ${ctx.repoPaths[index]!.repoRoot}`,
      );
    }
  }
  return {
    slug,
    root: expectedRoot,
    repos: entries.sort((a, b) => a.index - b.index).map((entry) => entry.repo),
  };
}

/** The layout's name for one declared checkout, or undefined when it names none. */
function layoutName(layout: GroveLayout, repoRoot: string): string | undefined {
  const wanted = canonicalPath(repoRoot);
  return layout.repos.find((repo) => canonicalPath(repo.root) === wanted)?.name;
}

/**
 * Removes a workspace directory no grove record lists, e.g. after a killed
 * create. Its worktree registrations are pruned first so the retry can add
 * them again at the same paths.
 */
async function clearStaleTree(
  ctx: TaskTreeContext,
  layout: GroveLayout,
  root: string,
): Promise<void> {
  for (const [index, paths] of ctx.repoPaths.entries()) {
    const name = layoutName(layout, paths.repoRoot);
    if (name === undefined) continue;
    const worktree = path.join(root, name);
    if (fs.existsSync(worktree)) await reapGateProcesses(worktree);
    await ctx.repos[index]!.writeLock.runExclusive(async () => {
      await git(paths.repoRoot, ["worktree", "remove", "--force", worktree], {
        allowFail: true,
      });
      await git(paths.repoRoot, ["worktree", "prune"], { allowFail: true });
    });
  }
  fs.rmSync(root, { recursive: true, force: true });
}

/** True when an existing workspace is this task's complete, live tree. */
function workspaceMatches(
  ctx: TaskTreeContext,
  layout: GroveLayout,
  workspace: ListedWorkspace,
  branch: string,
  wanted: ReadonlySet<number>,
): boolean {
  if (workspace.branch !== branch) return false;
  if (
    canonicalPath(workspace.path) !==
    canonicalPath(
      taskWorktreesRoot(
        { paths: primaryGoalPaths(ctx) },
        branchSlug(ctx, branch),
      ),
    )
  ) {
    return false;
  }
  const seen = new Set<number>();
  for (const repo of workspace.repos) {
    const index = declaredIndex(ctx, repo.sourceRepo);
    if (index === undefined || !wanted.has(index)) return false;
    if (repo.branch !== branch || !fs.existsSync(repo.path)) return false;
    const name = layout.repos.find(
      (entry) => canonicalPath(entry.root) === canonicalPath(repo.sourceRepo),
    )?.name;
    if (name !== repo.repoName) return false;
    seen.add(index);
  }
  return seen.size === wanted.size;
}

/**
 * Attaches one grove workspace per repo to the kernel's pre-created task
 * branches. A repo whose branch is absent gets no tree; grove never picks a
 * start point. An existing complete tree is reused, and a stale one is removed
 * before the create so a killed launch can retry.
 */
export async function createGroveTaskTree(
  ctx: TaskTreeContext,
  task: TaskFile,
): Promise<TaskTree> {
  const layout = readLayout(ctxTarget(ctx), layoutPath(ctx));
  const home = writeGroveConfig(ctx, layout);
  const branch = taskBranchName({ paths: primaryGoalPaths(ctx) }, task.slug);
  const wanted = new Set<number>();
  for (const [index, paths] of ctx.repoPaths.entries()) {
    if (await taskBranchPresent(paths.repoRoot, branch)) wanted.add(index);
  }
  if (wanted.size === 0) {
    return {
      slug: task.slug,
      root: taskWorktreesRoot({ paths: primaryGoalPaths(ctx) }, task.slug),
      repos: [],
    };
  }
  const existing = (await listWorkspaces(home)).filter(
    (workspace) => workspace.name === task.slug || workspace.branch === branch,
  );
  if (existing.length > 1) {
    throw new Error(
      `grove holds more than one workspace for task "${task.slug}": ${existing
        .map((workspace) => workspace.name)
        .join(", ")}`,
    );
  }
  const found = existing[0];
  if (
    found !== undefined &&
    workspaceMatches(ctx, layout, found, branch, wanted)
  ) {
    return treeFromWorkspace(ctx, layout, found, branch, wanted, false);
  }
  if (found !== undefined) {
    await deleteWorkspaces(ctx, home, [found.name]);
  }
  const names = [...wanted]
    .map((index) => layoutName(layout, ctx.repoPaths[index]!.repoRoot))
    .filter((name): name is string => name !== undefined);
  if (names.length !== wanted.size) {
    throw new Error(
      `grove layout "${layout.file}" does not name every prepared repo`,
    );
  }
  await clearStaleTree(
    ctx,
    layout,
    taskWorktreesRoot({ paths: primaryGoalPaths(ctx) }, task.slug),
  );
  await runGw(home, ["create", task.slug, "-b", branch, "-r", names.join(",")]);
  const created = (await listWorkspaces(home)).find(
    (workspace) => workspace.name === task.slug,
  );
  if (created === undefined) {
    throw new Error(
      `gw create ${task.slug} reported success but listed no workspace`,
    );
  }
  return treeFromWorkspace(ctx, layout, created, branch, wanted, true);
}

/** Every task workspace of this goal, primary first inside each tree. */
export async function listGroveTaskTrees(
  ctx: TaskTreeContext,
): Promise<readonly TaskTree[]> {
  const layout = readLayout(ctxTarget(ctx), layoutPath(ctx));
  const home = writeGroveConfig(ctx, layout);
  const prefix = taskBranchPrefix({ paths: primaryGoalPaths(ctx) });
  const trees = new Map<string, TaskTree>();
  for (const workspace of await listWorkspaces(home)) {
    if (!workspace.branch.startsWith(prefix)) continue;
    const branch = workspace.branch;
    const slug = branchSlug(ctx, branch);
    if (trees.has(slug)) {
      throw new Error(`grove holds more than one workspace for task "${slug}"`);
    }
    trees.set(
      slug,
      treeFromWorkspace(ctx, layout, workspace, branch, new Set(), false),
    );
  }
  return [...trees.values()].sort((a, b) =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
  );
}

/**
 * Removes this task's workspace, keeping its branches: grove deletes branches
 * with the workspace, so the adapter records each tip first and restores the
 * refs afterwards. A stale record whose directory is gone is removed too, and
 * a second call is a no-op.
 */
export async function removeGroveTaskTree(
  ctx: TaskTreeContext,
  task: Pick<TaskFile, "slug">,
): Promise<void> {
  const layout = readLayout(ctxTarget(ctx), layoutPath(ctx));
  const home = writeGroveConfig(ctx, layout);
  const branch = taskBranchName({ paths: primaryGoalPaths(ctx) }, task.slug);
  const doomed = (await listWorkspaces(home)).filter(
    (workspace) => workspace.name === task.slug || workspace.branch === branch,
  );
  await deleteWorkspaces(
    ctx,
    home,
    doomed.map((workspace) => workspace.name),
  );
}

function ctxTarget(ctx: TaskTreeContext): LaunchTarget {
  return ctx.target ?? repoTarget(primaryGoalPaths(ctx).repoRoot);
}

/** The layout file this project's config selects, relative to the launch target. */
function layoutPath(ctx: TaskTreeContext): string {
  const selection = ctx.config.gitBackEnd;
  if (selection === undefined || selection === "git") {
    throw new Error("grove backend selected without a gitBackEnd layout");
  }
  return selection.layout;
}
