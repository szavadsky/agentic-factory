/** Per-repo tree tuple keys for task gates, goal heads, and merge checks. */

import { git } from "../../core/git/exec.js";
import type { GoalPaths, KernelRuntime } from "../types.js";
import { integrationHead, treeSha } from "./checkout.js";
import { repoTaskWorktreePath } from "./names.js";
import type { EnsuredWorktree } from "./types.js";

type RepoSetRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repoPaths">>;

function runtimeRepoPaths(runtime: RepoSetRuntime): readonly GoalPaths[] {
  return runtime.repoPaths && runtime.repoPaths.length > 0
    ? runtime.repoPaths
    : [runtime.paths];
}

function formatTreeTuple(trees: readonly string[]): string {
  return trees.join(":");
}

async function refTreeSha(repoRoot: string, ref: string): Promise<string> {
  const res = await git(repoRoot, ["rev-parse", `${ref}^{tree}`]);
  return res.stdout.trim();
}

/**
 * Per-repo tree tuple of a task's worktrees in manifest order. A one-repo
 * project produces its single SHA directly; `primaryWorktree` overrides repo 0's
 * worktree path when supplied.
 */
export async function taskTreeTuple(
  runtime: RepoSetRuntime,
  slug: string,
  primaryWorktree?: string,
): Promise<string> {
  const repoPaths = runtimeRepoPaths(runtime);
  const trees: string[] = [];
  for (const [index, paths] of repoPaths.entries()) {
    const wt =
      index === 0 && primaryWorktree !== undefined
        ? primaryWorktree
        : repoTaskWorktreePath(
            { paths: runtime.paths, repoPaths },
            slug,
            paths,
          );
    trees.push(await treeSha(wt));
  }
  return formatTreeTuple(trees);
}

/**
 * Per-repo tree tuple of the goal's integration heads in manifest order.
 * `primaryHead` overrides repo 0's ref/commit when already resolved.
 */
export async function headTreeTuple(
  runtime: RepoSetRuntime,
  primaryHead?: string,
): Promise<string> {
  const repoPaths = runtimeRepoPaths(runtime);
  const trees: string[] = [];
  for (const [index, paths] of repoPaths.entries()) {
    const head =
      index === 0 && primaryHead !== undefined
        ? primaryHead
        : await integrationHead(runtime, paths);
    trees.push(await refTreeSha(paths.repoRoot, head));
  }
  return formatTreeTuple(trees);
}

/**
 * Per-repo tree tuple of the start points recorded when a continuation
 * worktree was created, in manifest order.
 */
export async function ensuredHeadTreeTuple(
  runtime: Pick<KernelRuntime, "paths">,
  ensured: Pick<EnsuredWorktree, "startPoint"> &
    Partial<Pick<EnsuredWorktree, "repos">>,
): Promise<string> {
  if (!ensured.repos || ensured.repos.length === 0) {
    return refTreeSha(runtime.paths.repoRoot, ensured.startPoint);
  }
  const trees: string[] = [];
  for (const entry of ensured.repos) {
    trees.push(await refTreeSha(entry.repoRoot, entry.startPoint));
  }
  return formatTreeTuple(trees);
}

/**
 * Per-repo tree tuple for merge-checks, in manifest order. `scratches` maps
 * changed repos' repo roots to their squashed scratch worktrees; a repo absent
 * from it did not change and contributes its current integration head tree.
 */
export async function mergeTreeTuple(
  runtime: RepoSetRuntime,
  scratches: ReadonlyMap<string, string>,
): Promise<string> {
  const repoPaths = runtimeRepoPaths(runtime);
  const trees: string[] = [];
  for (const paths of repoPaths) {
    const scratch = scratches.get(paths.repoRoot);
    if (scratch !== undefined) {
      trees.push(await treeSha(scratch));
    } else {
      const head = await integrationHead(runtime, paths);
      trees.push(await refTreeSha(paths.repoRoot, head));
    }
  }
  return formatTreeTuple(trees);
}
