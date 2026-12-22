/**
 * The pre-check and pre-turn branch sync: merge the goal head into the task
 * branch, record the kernel advance, and hand a conflict to the one extra dev
 * turn instead of parking.
 */

import path from "node:path";

import { makeCause } from "./cause.js";
import { parkTask, recordBaseAdvance } from "./flow-meta.js";
import type { PendingResolve, TaskMeta, TaskSync } from "./flow-types.js";
import { taskBranchAhead } from "./integrate/landing.js";
import { scriptMeta } from "./record.js";
import { acceptedSyncDropsForTask } from "./sync-drop-acceptance.js";
import type { KernelRuntime, TaskFile } from "./types.js";
import {
  type BranchSync,
  type EnsuredWorktree,
  ensuredHeadTreeTuple,
  headSha,
  headTreeTuple,
  type RepoBranchSync,
  syncTaskRepos,
  taskRepoWorktrees,
  taskTreeTuple,
} from "./worktree.js";
import { syncBranch } from "./worktree/sync.js";

/**
 * A worktree to sync; `repos` and `startPoint` let a creation advance record
 * the heads it merged.
 */
type SyncTarget = Pick<EnsuredWorktree, "path"> &
  Partial<Pick<EnsuredWorktree, "repos" | "startPoint">>;

async function recordAdvance(
  runtime: KernelRuntime,
  meta: TaskMeta,
  target: SyncTarget,
  sync: BranchSync,
  movedSibling: boolean,
): Promise<void> {
  const headTree =
    sync.kind === "current" && !movedSibling && target.startPoint !== undefined
      ? await ensuredHeadTreeTuple(runtime, {
          startPoint: target.startPoint,
          repos: target.repos,
        })
      : await headTreeTuple(runtime, sync.head);
  await recordBaseAdvance(
    runtime,
    meta,
    await headSha(target.path),
    await taskTreeTuple(runtime, meta.slug, target.path),
    headTree,
  );
}

/**
 * Whether a `nogit` task has no commits of its own. Such a task made no git
 * edits to sync or gate.
 */
export async function nogitWithoutCommits(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<boolean> {
  return task.nogit === true && !(await taskBranchAhead(runtime, task));
}

/**
 * Whether this task's branch must be kept current with the goal head. A
 * `nogit` type may deliver outside git, so its branch syncs only once it
 * carries its own commits: a no-commit branch never gains a sync merge commit
 * that would make it look ahead and land.
 */
export async function branchSyncDue(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<boolean> {
  return !(await nogitWithoutCommits(runtime, task));
}

/**
 * Syncs one task's worktrees, each repo's to its own goal head. `recordCurrent`
 * also records a base advance when the head is already contained: the creation
 * merge and a revision's first turn advance the branch without a turn, and the
 * next empty turn needs that tree as its baseline. A conflict names its repo in
 * every path, and so does a resolution merge that dropped a goal change: both
 * block the sync the same way. The primary repo's state decides `head`.
 */
export async function syncTaskBranch(
  runtime: KernelRuntime,
  meta: TaskMeta,
  target: SyncTarget,
  opts: { recordCurrent?: boolean } = {},
): Promise<TaskSync> {
  const initial = await syncTaskRepos(runtime, meta.slug, target.path);
  const repos = initial.some(
    ({ sync }) => sync.kind === "dropped" && sync.paths.length > 0,
  )
    ? await recheckAcceptedDrops(runtime, meta.slug, target.path, initial)
    : initial;
  const primary = repos[0]!.sync;
  const refused = repos.find(({ sync }) => sync.kind === "refused");
  if (refused?.sync.kind === "refused") {
    const detail = `${
      repos.length > 1 ? `${path.basename(refused.repoRoot)}: ` : ""
    }${refused.sync.detail}`;
    await parkTask(runtime, meta, makeCause("conflict", detail));
    return { kind: "refused", head: primary.head, detail, repos };
  }
  const blocked = repos.find(
    ({ sync }) => sync.kind === "conflict" || sync.kind === "dropped",
  );
  if (blocked) {
    return {
      kind: "conflict",
      head: primary.head,
      paths: conflictPaths(repos),
      ...(blocked.sync.kind === "dropped" && blocked.sync.detail !== undefined
        ? { detail: blocked.sync.detail }
        : {}),
      repos,
    };
  }
  const merged = repos.some(({ sync }) => sync.kind === "merged");
  if (merged || opts.recordCurrent === true)
    await recordAdvance(
      runtime,
      meta,
      target,
      primary,
      repos.slice(1).some(({ sync }) => sync.kind === "merged"),
    );
  return { kind: "ready", head: primary.head, merged, repos };
}

async function recheckAcceptedDrops(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
  repos: readonly RepoBranchSync[],
): Promise<RepoBranchSync[]> {
  const records = await runtime.store.listRecords();
  const multiRepo = repos.length > 1;
  const worktrees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  const byRoot = new Map(
    worktrees.map((entry) => [path.resolve(entry.paths.repoRoot), entry]),
  );
  const updated: RepoBranchSync[] = [];
  for (const item of repos) {
    if (item.sync.kind !== "dropped" || item.sync.paths.length === 0) {
      updated.push(item);
      continue;
    }
    const acceptedDrops = acceptedSyncDropsForTask(
      records,
      slug,
      multiRepo ? item.repo : undefined,
    );
    const wt = byRoot.get(path.resolve(item.repoRoot));
    if (acceptedDrops.size === 0 || wt === undefined) {
      updated.push(item);
      continue;
    }
    updated.push({
      ...item,
      sync: await syncBranch(runtime, wt.path, wt.paths, { acceptedDrops }),
    });
  }
  return updated;
}

/** Every conflicted repo's merge, each with its own goal head and unprefixed paths. */
export function conflictedRepos(
  repos: readonly RepoBranchSync[],
): PendingResolve[] {
  return repos.flatMap(({ repo, repoRoot, sync }) =>
    sync.kind === "conflict" || sync.kind === "dropped"
      ? [{ repo, repoRoot, head: sync.head, paths: sync.paths }]
      : [],
  );
}

/** Conflicted paths of every repo; a multi-repo set prefixes each with its repo's name. */
function conflictPaths(repos: readonly RepoBranchSync[]): string[] {
  return repos.flatMap(({ repo, sync }) =>
    sync.kind === "conflict" || sync.kind === "dropped"
      ? sync.paths.map((file) => (repos.length > 1 ? `${repo}/${file}` : file))
      : [],
  );
}

/**
 * Records the conflict the extra dev turn resolves, naming every path.
 * Unresolved evidence records its detail and display stays bounded to the
 * first 20 paths.
 */
export async function recordSyncConflict(
  runtime: KernelRuntime,
  meta: TaskMeta,
  paths: readonly string[],
  detail?: string,
): Promise<void> {
  const bounded =
    paths.length > 20
      ? `${paths.slice(0, 20).join(", ")}, +${paths.length - 20} more`
      : paths.join(", ");
  const named = bounded || detail || "git reported no unmerged paths";
  await runtime.store.appendRecord(
    scriptMeta(meta.iteration, "sync", {
      slug: meta.slug,
      round: meta.round,
      revision: meta.revision,
      ...(meta.architect ? { architect: meta.architect } : {}),
    }),
    { ok: false, cause: makeCause("base-conflict", named) },
  );
}
