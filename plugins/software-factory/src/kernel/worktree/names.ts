/** Goal-scoped branch and path names a sweep can recognise without the checkout. */

import path from "node:path";
import { repositoryId } from "../config/paths.js";
import type { GoalPaths, KernelRuntime } from "../types.js";

/** The goal slug every one of its branches, worktrees and checkouts carries. */
export function goalName(runtime: Pick<KernelRuntime, "paths">): string {
  return path.basename(runtime.paths.goalDir);
}

/** Task branches and worktrees are goal-scoped and disposable. */
export function taskBranchName(
  runtime: Pick<KernelRuntime, "paths">,
  slug: string,
): string {
  return `${taskBranchPrefix(runtime)}${slug}`;
}

/** The branch prefix every task worktree of this goal checks out. */
export function taskBranchPrefix(
  runtime: Pick<KernelRuntime, "paths">,
): string {
  // Not nested under the integration branch: refs/heads/factory/<goal> would
  // block refs/heads/factory/<goal>/<slug> as a file-vs-directory conflict.
  return `factory-task/${goalName(runtime)}/`;
}

/**
 * The combined parent holding one task worktree per repo. Gates run here once
 * over the whole project; a one-repo project's worktree is this same path.
 */
export function taskWorktreesRoot(
  runtime: Pick<KernelRuntime, "paths">,
  slug: string,
): string {
  return path.join(
    goalWorktreeRoot(runtime),
    `${goalName(runtime)}-tasks`,
    slug,
  );
}

/**
 * One repo's task worktree under the combined parent, keyed by its repository
 * id so two projects sharing a basename never nest or collide.
 */
export function repoTaskWorktreePath(
  runtime: Pick<KernelRuntime, "paths" | "repoPaths">,
  slug: string,
  paths: GoalPaths,
): string {
  const root = taskWorktreesRoot(runtime, slug);
  if (runtime.repoPaths.length <= 1) return root;
  return path.join(root, repositoryId(paths.repoRoot));
}

/** The task slug a worktree path names; a sibling path shares the task's parent. */
export function taskSlugForWorktree(
  runtime: Pick<KernelRuntime, "paths" | "repoPaths">,
  taskWorktree: string,
): string {
  if ((runtime.repoPaths?.length ?? 0) <= 1) return path.basename(taskWorktree);
  const parent = path.dirname(path.resolve(taskWorktree));
  const slug = path.basename(parent);
  return path.resolve(taskWorktreesRoot(runtime, slug)) === parent
    ? slug
    : path.basename(taskWorktree);
}

/**
 * The manifest repo's task worktree: the combined parent for a one-repo
 * project, else its own directory under that parent. Singular callers read
 * this repo's git state; the siblings live in the same parent.
 */
export function taskWorktreePath(
  runtime: Pick<KernelRuntime, "paths" | "repoPaths">,
  slug: string,
): string {
  return repoTaskWorktreePath(runtime, slug, runtime.paths);
}

/**
 * The directory holding this goal's checkouts and nothing else. It follows the
 * resolved checkout, so an existing checkout at the pre-repo-id path keeps its
 * task worktrees and merge scratch beside it.
 */
export function goalWorktreeRoot(
  runtime: Pick<KernelRuntime, "paths">,
): string {
  return path.dirname(runtime.paths.goalCheckout);
}

/**
 * The directory holding this goal's merge scratch worktrees. They are
 * detached at the integration head, so a squash commit can be gated without
 * touching the stable goal checkout.
 */
export function mergeScratchRoot(
  runtime: Pick<KernelRuntime, "paths">,
): string {
  return path.join(goalWorktreeRoot(runtime), `${goalName(runtime)}-merge`);
}

/**
 * One repo's merge scratch worktree under the shared root: the root itself
 * for a one-repo project, else its own directory keyed by repository id.
 */
export function mergeScratchPath(
  runtime: Pick<KernelRuntime, "paths"> &
    Partial<Pick<KernelRuntime, "repoPaths">>,
  paths: GoalPaths = runtime.paths,
): string {
  const root = mergeScratchRoot(runtime);
  if (!runtime.repoPaths || runtime.repoPaths.length <= 1) return root;
  return path.join(root, repositoryId(paths.repoRoot));
}
