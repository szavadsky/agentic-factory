/**
 * The pre-check and pre-turn branch sync: merge the goal head into the task
 * branch, record the kernel advance, and hand a conflict to the one extra dev
 * turn instead of parking.
 */

import path from "node:path";

import { ensureWorktreeSetup } from "../core/checks/setup.js";
import { makeCause } from "./cause.js";
import { clearFaultTarget, setupFaultTarget } from "./fault-policy.js";
import { recordBaseAdvance } from "./flow-meta.js";
import type {
  PendingResolve,
  TaskActionResult,
  TaskMeta,
  TaskSync,
} from "./flow-types.js";
import { taskBranchAhead } from "./integrate/landing.js";
import { scriptMeta } from "./record.js";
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
 * Re-runs worktree setup for the task's repo worktrees (optionally limited to
 * specific manifest indices) whose lockfile fingerprint changed. Clears the
 * setup fault target when any repo ran setup cleanly; returns the failure
 * detail, prefixed with the repo name in a multi-repo project, on first error.
 */
export async function ensureTaskRepoSetup(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
  only?: ReadonlySet<number>,
): Promise<string | undefined> {
  const commands = runtime.configs.repo.setup;
  if (commands.length === 0) return undefined;
  if (only && only.size === 0) return undefined;
  const worktrees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  let ranSetup = false;
  for (const [index, entry] of worktrees.entries()) {
    if (only && !only.has(index)) continue;
    const setup = await ensureWorktreeSetup({ commands, cwd: entry.path });
    if (setup && !setup.ok) {
      const repoLabel =
        worktrees.length > 1 ? `${path.basename(entry.paths.repoRoot)}: ` : "";
      return `${repoLabel}${setup.error ?? "unknown"}`;
    }
    if (setup?.ok) ranSetup = true;
  }
  if (ranSetup) clearFaultTarget(runtime, "setup", setupFaultTarget(runtime));
  return undefined;
}

/**
 * Re-runs worktree setup after branch sync for every non-conflicted repo whose
 * lockfile fingerprint changed. Skipped repos (`conflict` or `refused`) are
 * never installed against conflict markers or broken trees.
 */
async function ensureSyncedSetup(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
  repos: readonly RepoBranchSync[],
): Promise<string | undefined> {
  const ready = new Set<number>();
  for (const [index, entry] of repos.entries()) {
    if (entry.sync.kind === "merged" || entry.sync.kind === "current") {
      ready.add(index);
    }
  }
  return ensureTaskRepoSetup(runtime, slug, primaryWorktree, ready);
}

/**
 * Syncs one task's worktrees, each repo's to its own goal head. `recordCurrent`
 * also records a base advance when the head is already contained: the creation
 * merge and a revision's first turn advance the branch without a turn, and the
 * next empty turn needs that tree as its baseline. After syncing, non-conflicted
 * repos re-check worktree setup so a merged lockfile update installs before the
 * next gate or agent turn runs. A conflict names its repo in every path. The
 * primary repo's state decides `head`.
 */
export async function syncTaskBranch(
  runtime: KernelRuntime,
  meta: TaskMeta,
  target: SyncTarget,
  opts: { recordCurrent?: boolean } = {},
): Promise<TaskSync> {
  const repos = await syncTaskRepos(runtime, meta.slug, target.path);
  const primary = repos[0]!.sync;
  const refused = repos.find(({ sync }) => sync.kind === "refused");
  if (refused?.sync.kind === "refused") {
    const detail = `${
      repos.length > 1 ? `${path.basename(refused.repoRoot)}: ` : ""
    }${refused.sync.detail}`;
    return { kind: "refused", head: primary.head, detail, repos };
  }
  const hasConflict = repos.some(({ sync }) => sync.kind === "conflict");
  const merged = repos.some(({ sync }) => sync.kind === "merged");
  if (!hasConflict && (merged || opts.recordCurrent === true))
    await recordAdvance(
      runtime,
      meta,
      target,
      primary,
      repos.slice(1).some(({ sync }) => sync.kind === "merged"),
    );
  const setupError = await ensureSyncedSetup(
    runtime,
    meta.slug,
    target.path,
    repos,
  );
  if (setupError !== undefined) {
    return {
      kind: "setup-failed",
      head: primary.head,
      detail: setupError,
      repos,
    };
  }
  if (hasConflict) {
    return {
      kind: "conflict",
      head: primary.head,
      paths: conflictPaths(repos),
      repos,
    };
  }
  return { kind: "ready", head: primary.head, merged, repos };
}

/** Every conflicted repo's merge, each with its own goal head and unprefixed paths. */
export function conflictedRepos(
  repos: readonly RepoBranchSync[],
): PendingResolve[] {
  return repos.flatMap(({ repo, repoRoot, sync }) =>
    sync.kind === "conflict"
      ? [{ repo, repoRoot, head: sync.head, paths: sync.paths }]
      : [],
  );
}

/** Conflicted paths of every repo; a multi-repo set prefixes each with its repo's name. */
function conflictPaths(repos: readonly RepoBranchSync[]): string[] {
  return repos.flatMap(({ repo, sync }) =>
    sync.kind === "conflict"
      ? sync.paths.map((file) => (repos.length > 1 ? `${repo}/${file}` : file))
      : [],
  );
}

function syncRecordStart(meta: TaskMeta) {
  return scriptMeta(meta.iteration, "sync", {
    slug: meta.slug,
    round: meta.round,
    revision: meta.revision,
    ...(meta.architect ? { architect: meta.architect } : {}),
    flowRevision: meta.flowRevision,
  });
}

/**
 * Records the conflict the extra dev turn resolves, naming every path, with
 * the display bounded to the first 20.
 */
export async function recordSyncConflict(
  runtime: KernelRuntime,
  meta: TaskMeta,
  paths: readonly string[],
): Promise<void> {
  const bounded =
    paths.length > 20
      ? `${paths.slice(0, 20).join(", ")}, +${paths.length - 20} more`
      : paths.join(", ");
  const named = bounded || "git reported no unmerged paths";
  await runtime.store.appendRecord(syncRecordStart(meta), {
    ok: false,
    cause: makeCause("base-conflict", named),
  });
}

/** Records a refused branch sync without parking the task here. */
export async function recordSyncRefusal(
  runtime: KernelRuntime,
  meta: TaskMeta,
  detail: string,
): Promise<void> {
  await runtime.store.appendRecord(syncRecordStart(meta), {
    ok: false,
    cause: makeCause("conflict", detail),
  });
}

/** Records a failed post-sync worktree setup and returns its retryable fault. */
export async function recordSyncSetupFailure(
  runtime: KernelRuntime,
  meta: TaskMeta,
  detail: string,
): Promise<TaskActionResult> {
  await runtime.store.appendRecord(
    scriptMeta(meta.iteration, "setup", {
      slug: meta.slug,
      round: meta.round,
      ...(meta.architect ? { architect: meta.architect } : {}),
      flowRevision: meta.flowRevision,
    }),
    { ok: false, cause: makeCause("setup", detail) },
  );
  return { infra: { cause: "setup", details: detail } };
}
