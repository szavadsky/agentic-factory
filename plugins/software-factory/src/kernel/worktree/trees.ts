/** Per-repo tree tuple keys for task gates, goal heads, and merge checks. */

import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import type { GoalPaths, KernelRuntime, TaskTree } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import { integrationHead, treeSha } from "./checkout.js";
import { repoTaskWorktreePath } from "./names.js";
import type {
  EnsuredWorktree,
  IntegrationHeads,
  TaskTreeSeam,
} from "./types.js";

type RepoSetRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repoPaths" | "configs" | "repos" | "target">>;

function runtimeRepoPaths(runtime: RepoSetRuntime): readonly GoalPaths[] {
  return runtime.repoPaths && runtime.repoPaths.length > 0
    ? runtime.repoPaths
    : [runtime.paths];
}

/**
 * Integration heads captured per repo in manifest order and keyed by repo root.
 */
export async function captureIntegrationHeads(
  runtime: RepoSetRuntime,
): Promise<IntegrationHeads> {
  const heads: string[] = [];
  const byRepo = new Map<string, string>();
  for (const paths of runtimeRepoPaths(runtime)) {
    const head = await integrationHead(runtime, paths);
    heads.push(head);
    byRepo.set(paths.repoRoot, head);
  }
  return { head: heads[0]!, heads, byRepo };
}

function formatTreeTuple(trees: readonly string[]): string {
  return trees.join(":");
}

async function refTreeSha(repoRoot: string, ref: string): Promise<string> {
  const res = await git(repoRoot, ["rev-parse", `${ref}^{tree}`]);
  return res.stdout.trim();
}

function backendSeamOf(runtime: RepoSetRuntime): TaskTreeSeam | undefined {
  if (!runtime.configs || !runtime.repoPaths || !runtime.repos)
    return undefined;
  return taskTreeSeam({
    configs: runtime.configs,
    repoPaths: runtime.repoPaths,
    repos: runtime.repos,
    ...(runtime.target ? { target: runtime.target } : {}),
  });
}

/**
 * The backend-owned tree of one task, or undefined for a kernel-owned layout
 * or when a branch-keyed backend listing no longer names the tree (every
 * worktree switched off the task branch).
 */
async function taskTree(
  runtime: RepoSetRuntime,
  slug: string,
): Promise<TaskTree | undefined> {
  const seam = backendSeamOf(runtime);
  if (seam === undefined) return undefined;
  return (await seam.backend.listTaskTrees(seam.ctx)).find(
    (candidate) => candidate.slug === slug,
  );
}

async function isRegisteredWorktree(
  repoRoot: string,
  path: string,
): Promise<boolean> {
  const res = await git(repoRoot, ["worktree", "list", "--porcelain"], {
    allowFail: true,
  });
  if (res.code !== 0) return false;
  const target = canonicalPath(path);
  return res.stdout
    .split("\n")
    .some(
      (line) =>
        line.startsWith("worktree ") &&
        canonicalPath(line.slice("worktree ".length).trim()) === target,
    );
}

/**
 * Each repo's worktree of a task in manifest order, with `primaryWorktree`
 * overriding repo 0's path. A backend-owned tree names each repo's real
 * worktree, so its repo directory names never have to match the kernel's.
 * A worktree moved off the task branch vanishes from a branch-keyed backend
 * listing; the kernel path then stands in for it, falling back to the
 * registered kernel worktree while that worktree exists.
 */
export async function taskRepoWorktrees(
  runtime: RepoSetRuntime,
  slug: string,
  primaryWorktree?: string,
): Promise<{ paths: GoalPaths; path: string }[]> {
  const repoPaths = runtimeRepoPaths(runtime);
  const backendTree = await taskTree(runtime, slug);
  const backendSeam = backendSeamOf(runtime);
  const worktrees: { paths: GoalPaths; path: string }[] = [];
  for (const [index, paths] of repoPaths.entries()) {
    const backendRepo = backendTree?.repos.find(
      (repo) => canonicalPath(repo.repoRoot) === canonicalPath(paths.repoRoot),
    );
    const candidate =
      index === 0 && primaryWorktree !== undefined
        ? primaryWorktree
        : (backendRepo?.path ??
          repoTaskWorktreePath(
            {
              paths: runtime.paths,
              repoPaths,
              ...(runtime.target ? { target: runtime.target } : {}),
            },
            slug,
            paths,
          ));
    if (
      backendSeam !== undefined &&
      backendRepo === undefined &&
      !(await isRegisteredWorktree(paths.repoRoot, candidate))
    ) {
      throw new Error(
        backendTree === undefined
          ? `git backend "${backendSeam.backend.name}" has no tree for task "${slug}"`
          : `git backend tree for task "${slug}" has no worktree for ${paths.repoRoot}`,
      );
    }
    worktrees.push({ paths, path: candidate });
  }
  return worktrees;
}

/**
 * Per-repo tree tuple of a task's worktrees in manifest order. A one-repo
 * project produces its single SHA directly; `primaryWorktree` overrides repo 0's
 * worktree path when supplied. A backend-owned tree names each repo's real
 * worktree, so its repo directory names never have to match the kernel's.
 */
export async function taskTreeTuple(
  runtime: RepoSetRuntime,
  slug: string,
  primaryWorktree?: string,
): Promise<string> {
  const trees: string[] = [];
  for (const { path } of await taskRepoWorktrees(
    runtime,
    slug,
    primaryWorktree,
  ))
    trees.push(await treeSha(path));
  return formatTreeTuple(trees);
}

/**
 * Per-repo tree tuple of the goal's integration heads in manifest order.
 * `primaryHead` overrides repo 0's ref/commit when already resolved;
 * `repoHeads` overrides any repo's by its repo root, so a sibling's head is
 * only ever read in the sibling's own repository.
 */
export async function headTreeTuple(
  runtime: RepoSetRuntime,
  primaryHead?: string,
  repoHeads?: ReadonlyMap<string, string>,
): Promise<string> {
  const repoPaths = runtimeRepoPaths(runtime);
  const trees: string[] = [];
  for (const [index, paths] of repoPaths.entries()) {
    const head =
      repoHeads?.get(paths.repoRoot) ??
      (index === 0 && primaryHead !== undefined
        ? primaryHead
        : await integrationHead(runtime, paths));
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

/**
 * SHA of the commit `HEAD` points at in the repository at `cwd`.
 */
export async function headSha(cwd: string): Promise<string> {
  const res = await git(cwd, ["rev-parse", "HEAD"]);
  return res.stdout.trim();
}

/**
 * `[head, tree]` pair for the repository at `cwd`: the SHA of `HEAD` and
 * the SHA of that commit's tree. `knownHead` supplies the head when the
 * caller has already resolved it, so only its tree is read.
 */
export async function headTreePair(
  cwd: string,
  knownHead?: string,
): Promise<{ head: string; tree: string }> {
  try {
    if (knownHead !== undefined) {
      const res = await git(cwd, ["rev-parse", `${knownHead}^{tree}`]);
      return { head: knownHead, tree: res.stdout.trim() };
    }
    const res = await git(cwd, ["rev-parse", "HEAD", "HEAD^{tree}"]);
    const [head, tree] = res.stdout.trim().split("\n");
    if (!head || !tree) throw new Error("rev-parse HEAD HEAD^{tree} failed");
    return { head, tree };
  } catch {
    return { head: await headSha(cwd), tree: await treeSha(cwd) };
  }
}
