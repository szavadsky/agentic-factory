/** Creating and ensuring a task's worktree in every repo of the project. */

import fs from "node:fs";
import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import { git } from "../../core/git/exec.js";
import { WorktreeConflictError } from "../../core/git/merge.js";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import type {
  EnsuredWorktree,
  ResolvedRepoStart,
  TaskRepoWorktree,
  UnresolvedRepoStart,
  WorktreeCreation,
} from "./types.js";
import {
  branchExists,
  integrationHead,
  registeredWorktrees,
} from "./checkout.js";
import { abortInFlightMerge, mergeRef } from "./merge-ref.js";
import {
  repoTaskWorktreePath,
  taskBranchName,
  taskWorktreesRoot,
} from "./names.js";
import { addWorktree } from "./add.js";
import { healExistingTaskWorktree } from "./heal.js";
import { discardCreatedWorktree } from "./remove.js";
import {
  assembleEnsured,
  ensureBackendTaskWorktree,
  failedSetupWorktree,
} from "./task-backend.js";

/** Adds one repo's task worktree and, for a continuation, merges the head into it. */
async function createRepoWorktree(
  runtime: KernelRuntime,
  repo: Repo,
  paths: GoalPaths,
  wtPath: string,
  branch: string,
  startSha: string,
  startPoint: string,
  mergeGoal: boolean,
): Promise<WorktreeCreation> {
  let current = startPoint;
  let conflict: WorktreeCreation["conflict"];
  await repo.writeLock.runExclusive(async () => {
    await addWorktree(paths.repoRoot, wtPath, { branch, startPoint: startSha });
    if (!mergeGoal) return;
    // The parked branch is never rewritten: only this continuation branch moves.
    // A conflict stays in progress for the first turn to resolve instead of
    // parking before it; the caller decides (first turn resolves, later parks).
    current = await integrationHead(runtime, paths);
    try {
      const attempt = await mergeRef(wtPath, current, repo.identityEnv(), {
        leaveConflict: true,
      });
      if (!attempt.ok) conflict = { paths: attempt.paths, head: current };
    } catch (error) {
      if (!(error instanceof WorktreeConflictError)) throw error;
      conflict = {
        paths: [...error.conflicts.unmerged, ...error.conflicts.markers].sort(),
        head: current,
      };
    }
  });
  return { startPoint: current, conflict };
}

/** The result for a repo whose task branch does not start from an existing branch. */
function missingBranchWorktree(
  repoRoot: string,
  wtPath: string,
  branch: string,
  branchPoint: string,
  error: string,
): TaskRepoWorktree {
  return {
    repoRoot,
    path: wtPath,
    branch,
    created: false,
    startPoint: branchPoint,
    error,
  };
}

/**
 * Resolves a repo's start point without writing anything. The goal branch is
 * the integration branch; a continuation's predecessor is the base task branch,
 * and a continuation repo missing that predecessor falls back to the goal
 * branch. Any missing branch a start needs leaves the repo unresolved, with an
 * error naming the repo.
 */
async function resolveRepoStart(
  runtime: KernelRuntime,
  task: TaskFile,
  index: number,
): Promise<ResolvedRepoStart | UnresolvedRepoStart> {
  const paths = runtime.repoPaths[index]!;
  const repo = runtime.repos[index]!;
  const branch = taskBranchName(runtime, task.slug);
  const goalBranch = paths.integrationBranch;
  const predecessor = task.base
    ? taskBranchName(runtime, task.base)
    : goalBranch;
  if (!task.base) {
    if (!(await branchExists(runtime, goalBranch, paths)))
      return {
        paths,
        slug: task.slug,
        branch,
        branchPoint: goalBranch,
        error: `branch "${goalBranch}" does not exist in repo ${paths.repoRoot}`,
      };
    const startSha = (
      await git(paths.repoRoot, ["rev-parse", goalBranch])
    ).stdout.trim();
    return {
      paths,
      slug: task.slug,
      repo,
      branch,
      startSha,
      startPoint: startSha,
      mergeGoal: false,
    };
  }
  const predecessorExists = await branchExists(runtime, predecessor, paths);
  const goalExists = await branchExists(runtime, goalBranch, paths);
  if (!goalExists)
    return {
      paths,
      slug: task.slug,
      branch,
      branchPoint: goalBranch,
      error: predecessorExists
        ? `goal branch "${goalBranch}" does not exist in repo ${paths.repoRoot}`
        : `branch "${predecessor}" does not exist in repo ${paths.repoRoot} and goal branch "${goalBranch}" does not exist there either`,
    };
  const goalTip = (
    await git(paths.repoRoot, ["rev-parse", goalBranch])
  ).stdout.trim();
  if (predecessorExists) {
    const startSha = (
      await git(paths.repoRoot, ["rev-parse", predecessor])
    ).stdout.trim();
    return {
      paths,
      slug: task.slug,
      repo,
      branch,
      startSha,
      startPoint: goalTip,
      mergeGoal: true,
    };
  }
  return {
    paths,
    slug: task.slug,
    repo,
    branch,
    startSha: goalTip,
    startPoint: goalTip,
    mergeGoal: false,
    baseFallback: { predecessorBranch: predecessor, goalBranch },
  };
}

/** Ensures one repo's worktree and runs the setup commands in it. */
async function ensureRepoWorktree(
  runtime: KernelRuntime,
  plan: ResolvedRepoStart,
): Promise<TaskRepoWorktree> {
  const { paths, repo, branch } = plan;
  const wtPath = repoTaskWorktreePath(runtime, plan.slug, paths);
  let startPoint = plan.startPoint;

  const registered = (await registeredWorktrees(runtime, paths)).map(
    canonicalPath,
  );
  let created = false;
  let conflict: WorktreeCreation["conflict"];
  // Registration alone never proves existence; recreate a missing tree.
  if (!registered.includes(canonicalPath(wtPath)) || !fs.existsSync(wtPath)) {
    const worktree = await createRepoWorktree(
      runtime,
      repo,
      paths,
      wtPath,
      branch,
      plan.startSha,
      plan.startPoint,
      plan.mergeGoal,
    );
    startPoint = worktree.startPoint;
    conflict = worktree.conflict;
    created = true;
  }

  const heal = created
    ? {}
    : await healExistingTaskWorktree({
        writeLock: repo.writeLock,
        repoRoot: paths.repoRoot,
        wtPath,
        branch,
        slug: plan.slug,
      });
  if ("error" in heal && heal.error) {
    return {
      repoRoot: paths.repoRoot,
      path: wtPath,
      branch,
      created,
      startPoint,
      error: heal.error,
      ...(heal.errorCauseKind === undefined
        ? {}
        : { errorCauseKind: heal.errorCauseKind }),
      ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
    };
  }

  // The marker lives in the worktree's git dir (outside the tree, so it never
  // enters a commit) and is keyed by the commands and lockfile content: a
  // crash between `worktree add` and setup still runs it, and a lockfile the
  // branch changed re-runs it.
  const setup = await ensureWorktreeSetup({
    commands: runtime.configs.repo.setup,
    cwd: wtPath,
  });
  if (setup && !setup.ok) {
    if (conflict) await abortInFlightMerge(wtPath);
    if (created) await discardCreatedWorktree(paths.repoRoot, wtPath);
    return failedSetupWorktree(
      paths.repoRoot,
      wtPath,
      branch,
      created,
      startPoint,
      setup,
      plan.baseFallback,
    );
  }
  return {
    repoRoot: paths.repoRoot,
    path: wtPath,
    branch,
    created,
    startPoint,
    setup,
    ...("healed" in heal && heal.healed ? { healed: heal.healed } : {}),
    ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
    ...(conflict ? { mergeConflict: conflict } : {}),
  };
}

/**
 * Ensures one worktree per repo under the task's combined parent. Every repo
 * runs its setup; the singular fields alias the manifest repo's entry, so the
 * one-repo case keeps today's shape, and `combinedPath` is the gate cwd.
 */
export async function ensureTaskWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<EnsuredWorktree> {
  const plans: (ResolvedRepoStart | UnresolvedRepoStart)[] = [];
  for (let index = 0; index < runtime.repoPaths.length; index += 1) {
    plans.push(await resolveRepoStart(runtime, task, index));
  }
  // A missing branch fails the task before anything is written: no branches and
  // no trees are created, and every repo reports its own outcome.
  if (plans.some((plan) => "error" in plan)) {
    const repos: TaskRepoWorktree[] = [];
    for (const plan of plans) {
      if ("error" in plan) {
        repos.push(
          missingBranchWorktree(
            plan.paths.repoRoot,
            repoTaskWorktreePath(runtime, task.slug, plan.paths),
            plan.branch,
            plan.branchPoint,
            plan.error,
          ),
        );
      } else {
        repos.push({
          repoRoot: plan.paths.repoRoot,
          path: repoTaskWorktreePath(runtime, task.slug, plan.paths),
          branch: plan.branch,
          created: false,
          startPoint: plan.startPoint,
          ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
        });
      }
    }
    return assembleEnsured(repos, taskWorktreesRoot(runtime, task.slug));
  }
  const resolved = plans.filter(
    (plan): plan is ResolvedRepoStart => !("error" in plan),
  );
  const seam = taskTreeSeam(runtime);
  if (seam) return ensureBackendTaskWorktree(runtime, task, seam, resolved);
  const repos: TaskRepoWorktree[] = [];
  for (const plan of resolved) {
    repos.push(await ensureRepoWorktree(runtime, plan));
  }
  return assembleEnsured(repos, taskWorktreesRoot(runtime, task.slug));
}
