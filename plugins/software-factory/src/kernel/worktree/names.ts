/** Goal-scoped branch and path names a sweep can recognise without the checkout. */

import path from "node:path";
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

/** The task branch name when the goal is known, else undefined: partial fixture runtimes cite no branch instead of throwing. */
export function taskBranchNameIfKnown(
  runtime: { paths?: GoalPaths },
  slug: string,
): string | undefined {
  const paths = runtime.paths;
  if (!paths?.goalDir) return undefined;
  return taskBranchName({ paths }, slug);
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

type WorkspaceRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repoPaths" | "target">>;

/**
 * The directory every repo's workspace-relative path resolves under: the
 * launch root of a workspace, else the manifest repo's parent.
 */
function workspaceRootOf(runtime: WorkspaceRuntime): string {
  return runtime.target?.kind === "workspace"
    ? runtime.target.root
    : path.dirname(runtime.paths.repoRoot);
}

/**
 * One repo's directory under a mirrored root, at its workspace-relative path
 * (nested allowed), so a command written against the workspace runs unchanged
 * in the combined tree. A one-repo project is the root itself.
 */
function mirroredRepoPath(
  runtime: WorkspaceRuntime,
  root: string,
  paths: GoalPaths,
): string {
  if (!runtime.repoPaths || runtime.repoPaths.length <= 1) return root;
  return path.join(
    root,
    path.relative(workspaceRootOf(runtime), paths.repoRoot),
  );
}

/** One repo's task worktree under the combined parent, at its workspace-relative path. */
export function repoTaskWorktreePath(
  runtime: WorkspaceRuntime,
  slug: string,
  paths: GoalPaths,
): string {
  return mirroredRepoPath(runtime, taskWorktreesRoot(runtime, slug), paths);
}

/**
 * The task slug a worktree path names: the first segment under the tasks
 * directory when the path lies in a task's mirrored tree, else its basename.
 */
export function taskSlugForWorktree(
  runtime: WorkspaceRuntime,
  taskWorktree: string,
): string {
  if ((runtime.repoPaths?.length ?? 0) <= 1) return path.basename(taskWorktree);
  const tasksDir = path.dirname(taskWorktreesRoot(runtime, "x"));
  const rel = path.relative(tasksDir, path.resolve(taskWorktree));
  const [slug] = rel.split(path.sep);
  return rel.startsWith("..") || path.isAbsolute(rel) || !slug
    ? path.basename(taskWorktree)
    : slug;
}

/**
 * The manifest repo's task worktree: the combined parent for a one-repo
 * project, else its own directory under that parent. Singular callers read
 * this repo's git state; the siblings live in the same parent.
 */
export function taskWorktreePath(
  runtime: WorkspaceRuntime,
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
 * touching the stable goal checkout. A slot is one concurrent landing
 * preparation's private scratch tree under the shared root, so preparations
 * for different tasks can build and gate in parallel while each slot's setup
 * survives for reuse by its next holder.
 */
export function mergeScratchRoot(
  runtime: Pick<KernelRuntime, "paths">,
  slot?: number,
): string {
  const root = path.join(
    goalWorktreeRoot(runtime),
    `${goalName(runtime)}-merge`,
  );
  return slot === undefined ? root : path.join(root, `slot-${slot}`);
}

/**
 * One repo's merge scratch worktree under the shared root, mirroring the
 * workspace layout like a task tree; the root itself for a one-repo project.
 */
export function mergeScratchPath(
  runtime: WorkspaceRuntime,
  paths: GoalPaths = runtime.paths,
  slot?: number,
): string {
  return mirroredRepoPath(runtime, mergeScratchRoot(runtime, slot), paths);
}

/**
 * The directory holding this goal's tester scratch worktrees. They are
 * detached at the integration head, so a tester pass can run without
 * touching the stable goal checkout.
 */
export function testerScratchRoot(
  runtime: Pick<KernelRuntime, "paths">,
): string {
  return path.join(goalWorktreeRoot(runtime), `${goalName(runtime)}-tester`);
}

/**
 * One repo's tester scratch worktree under the shared root, mirroring the
 * workspace layout like a task tree; the root itself for a one-repo project.
 * The `root` override lets prepareTesterTree reset under an explicit scratch dir.
 */
export function testerScratchPath(
  runtime: WorkspaceRuntime,
  paths: GoalPaths = runtime.paths,
  root: string = testerScratchRoot(runtime),
): string {
  return mirroredRepoPath(runtime, root, paths);
}

/**
 * The directory holding disposable cut-recheck scratch worktrees. They are
 * detached at a recorded cut tree so its gates can be re-run after the task
 * branch moved past it.
 */
export function cutScratchRoot(runtime: Pick<KernelRuntime, "paths">): string {
  return path.join(goalWorktreeRoot(runtime), `${goalName(runtime)}-cut`);
}

/**
 * One repo's cut-recheck worktree under an explicit scratch root, mirroring
 * the workspace layout like a task tree; the root itself for a one-repo project.
 */
export function cutScratchPath(
  runtime: WorkspaceRuntime,
  paths: GoalPaths = runtime.paths,
  root: string = cutScratchRoot(runtime),
): string {
  return mirroredRepoPath(runtime, root, paths);
}

/**
 * The directory holding disposable scratch worktrees detached at the goal
 * head, so gates can be re-run against it without touching the stable goal
 * checkout.
 */
export function goalHeadScratchRoot(
  runtime: Pick<KernelRuntime, "paths">,
): string {
  return path.join(goalWorktreeRoot(runtime), `${goalName(runtime)}-goal-head`);
}

/**
 * One repo's goal-head worktree under an explicit scratch root, mirroring
 * the workspace layout like a task tree; the root itself for a one-repo project.
 */
export function goalHeadScratchPath(
  runtime: WorkspaceRuntime,
  paths: GoalPaths = runtime.paths,
  root: string = goalHeadScratchRoot(runtime),
): string {
  return mirroredRepoPath(runtime, root, paths);
}
