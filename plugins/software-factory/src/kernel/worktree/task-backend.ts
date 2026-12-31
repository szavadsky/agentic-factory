/**
 * Ensuring a task's worktrees through the git backend that owns the
 * project's trees (the multi-repo layouts), plus the shared ensured-outcome
 * constructors the plain one-repo path in task.ts assembles its results with.
 */

import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { SetupResult } from "../../core/checks/setup.js";
import { git } from "../../core/git/exec.js";
import { WorktreeConflictError } from "../../core/git/merge.js";
import { canonicalPath } from "../../core/fs.js";
import type { BaseFallback } from "../record-types.js";
import type { KernelRuntime, TaskFile, TaskTreeRepo } from "../types.js";
import { branchExists, integrationHead } from "./checkout.js";
import { healExistingTaskWorktree } from "./heal.js";
import { abortInFlightMerge, mergeRef } from "./merge-ref.js";
import { discardCreatedWorktree } from "./remove.js";
import type {
  EnsuredWorktree,
  ResolvedRepoStart,
  TaskRepoWorktree,
  TaskTreeSeam,
  WorktreeCreation,
} from "./types.js";

/** The result for a created worktree whose setup failed. */
export function failedSetupWorktree(
  repoRoot: string,
  wtPath: string,
  branch: string,
  created: boolean,
  startPoint: string,
  setup: SetupResult,
  baseFallback?: Omit<BaseFallback, "repoRoot">,
): TaskRepoWorktree {
  return {
    repoRoot,
    path: wtPath,
    branch,
    created,
    startPoint,
    setup,
    error: setup.error,
    ...(baseFallback ? { baseFallback } : {}),
  };
}

/**
 * Creates the repo's task branch at the kernel's start point when missing.
 * The parked branch of a continuation is never rewritten; only the new task
 * branch moves.
 */
async function createTaskBranch(
  runtime: KernelRuntime,
  plan: ResolvedRepoStart,
): Promise<void> {
  await plan.repo.writeLock.runExclusive(async () => {
    if (!(await branchExists(runtime, plan.branch, plan.paths))) {
      await git(plan.paths.repoRoot, ["branch", plan.branch, plan.startSha]);
    }
  });
}

/**
 * A continuation's creation merge into a just-created backend tree. The
 * parked branch is never rewritten: only this continuation branch moves. A
 * conflict stays in progress for the first turn to resolve.
 */
async function mergeGoalOnCreation(
  runtime: KernelRuntime,
  plan: ResolvedRepoStart,
  entry: TaskTreeRepo,
): Promise<{ startPoint: string; conflict?: WorktreeCreation["conflict"] }> {
  let startPoint = plan.startPoint;
  let conflict: WorktreeCreation["conflict"];
  await plan.repo.writeLock.runExclusive(async () => {
    // The creation merge re-reads the head it advances to, exactly as the
    // one-repo path does inside its creation lock.
    const current = await integrationHead(runtime, plan.paths);
    startPoint = current;
    try {
      const attempt = await mergeRef(
        entry.path,
        current,
        plan.repo.identityEnv(),
        {
          leaveConflict: true,
        },
      );
      if (!attempt.ok) conflict = { paths: attempt.paths, head: current };
    } catch (error) {
      if (!(error instanceof WorktreeConflictError)) throw error;
      conflict = {
        paths: [...error.conflicts.unmerged, ...error.conflicts.markers].sort(),
        head: current,
      };
    }
  });
  return { startPoint, ...(conflict ? { conflict } : {}) };
}

/**
 * The reused-tree tail of one backend repo: heal a detached tree onto its
 * branch (or refuse it untouched), then run setup and report the outcome.
 */
async function finishBackendRepo(
  runtime: KernelRuntime,
  plan: ResolvedRepoStart,
  entry: TaskTreeRepo,
  startPoint: string,
  conflict: WorktreeCreation["conflict"],
): Promise<TaskRepoWorktree> {
  const created = entry.created === true;
  const heal = created
    ? {}
    : await healExistingTaskWorktree({
        writeLock: plan.repo.writeLock,
        repoRoot: plan.paths.repoRoot,
        wtPath: entry.path,
        branch: plan.branch,
        slug: plan.slug,
      });
  if ("error" in heal && heal.error) {
    return {
      repoRoot: plan.paths.repoRoot,
      path: entry.path,
      branch: entry.branch,
      created,
      startPoint,
      error: heal.error,
      ...(heal.errorCauseKind === undefined
        ? {}
        : { errorCauseKind: heal.errorCauseKind }),
      ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
    };
  }
  const setup = await ensureWorktreeSetup({
    commands: runtime.configs.repo.setup,
    cwd: entry.path,
  });
  if (setup && !setup.ok) {
    if (conflict) await abortInFlightMerge(entry.path);
    if (created) await discardCreatedWorktree(plan.paths.repoRoot, entry.path);
    return failedSetupWorktree(
      plan.paths.repoRoot,
      entry.path,
      entry.branch,
      created,
      startPoint,
      setup,
      plan.baseFallback,
    );
  }
  return {
    repoRoot: plan.paths.repoRoot,
    path: entry.path,
    branch: entry.branch,
    created,
    startPoint,
    setup,
    ...("healed" in heal && heal.healed ? { healed: heal.healed } : {}),
    ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
    ...(conflict ? { mergeConflict: conflict } : {}),
  };
}

/** A task's per-repo outcomes, the singular fields aliasing the primary repo. */
export function assembleEnsured(
  repos: TaskRepoWorktree[],
  combinedPath: string,
): EnsuredWorktree {
  const primary = repos[0]!;
  const failedSetup = repos.find((entry) => entry.setup && !entry.setup.ok);
  const errors = [
    ...new Set(
      repos.flatMap((entry) =>
        entry.error === undefined ? [] : [entry.error],
      ),
    ),
  ];
  const error = errors.length > 0 ? errors.join("; ") : undefined;
  const errorCauseKind = repos.find(
    (entry) => entry.errorCauseKind,
  )?.errorCauseKind;
  return {
    ...primary,
    ...(error === undefined ? {} : { error }),
    ...(errorCauseKind === undefined ? {} : { errorCauseKind }),
    ...(failedSetup?.setup ? { setup: failedSetup.setup } : {}),
    repos,
    combinedPath,
  };
}

/** Ensures one worktree per repo through the backend that owns the project's trees. */
export async function ensureBackendTaskWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
  seam: TaskTreeSeam,
  plans: readonly ResolvedRepoStart[],
): Promise<EnsuredWorktree> {
  for (const plan of plans) await createTaskBranch(runtime, plan);
  const tree = await seam.backend.createTaskTree(seam.ctx, task);
  const repos: TaskRepoWorktree[] = [];
  for (const plan of plans) {
    const entry = tree.repos.find(
      (candidate) =>
        canonicalPath(candidate.repoRoot) ===
        canonicalPath(plan.paths.repoRoot),
    );
    if (entry === undefined)
      throw new Error(
        `git backend "${seam.backend.name}" made no tree for ${plan.paths.repoRoot}`,
      );
    const merge =
      plan.mergeGoal && entry.created === true
        ? await mergeGoalOnCreation(runtime, plan, entry)
        : undefined;
    repos.push(
      await finishBackendRepo(
        runtime,
        plan,
        entry,
        merge?.startPoint ?? plan.startPoint,
        merge?.conflict,
      ),
    );
  }
  return assembleEnsured(repos, tree.root);
}
