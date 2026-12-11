/** Creating and ensuring a task's worktree in every repo of the project. */

import fs from "node:fs";
import path from "node:path";
import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { SetupResult } from "../../core/checks/setup.js";
import { git } from "../../core/git/exec.js";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { reapGateProcesses } from "../gates.js";
import type { BaseFallback } from "../record-types.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "../types.js";
import { taskTreeSeam } from "./backend.js";
import type { TaskTreeSeam } from "./types.js";
import type {
  EnsuredWorktree,
  TaskRepoWorktree,
  WorktreeCreation,
} from "./types.js";
import {
  abortInFlightMerge,
  branchExists,
  integrationHead,
  mergeRef,
  registeredWorktrees,
  treeSha,
} from "./checkout.js";
import {
  repoTaskWorktreePath,
  taskBranchName,
  taskWorktreesRoot,
} from "./names.js";
import { pruneSweptWorktrees } from "./sweep.js";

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
  if (fs.existsSync(wtPath)) {
    await reapGateProcesses(wtPath);
    fs.rmSync(wtPath, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  let current = startPoint;
  let conflict: WorktreeCreation["conflict"];
  await repo.writeLock.runExclusive(async () => {
    // Drop swept entries first: a stale registration at wtPath would fail the add.
    await pruneSweptWorktrees(paths.repoRoot);
    if (await branchExists(runtime, branch, paths)) {
      await git(paths.repoRoot, ["worktree", "add", wtPath, branch]);
    } else {
      await git(paths.repoRoot, [
        "worktree",
        "add",
        "-b",
        branch,
        wtPath,
        startSha,
      ]);
    }
    if (!mergeGoal) return;
    // The parked branch is never rewritten: only this continuation branch moves.
    // A conflict stays in progress for the first turn to resolve instead of
    // parking before it; the caller decides (first turn resolves, later parks).
    current = await integrationHead(runtime, paths);
    const attempt = await mergeRef(wtPath, current, repo.identityEnv(), {
      leaveConflict: true,
    });
    if (!attempt.ok) conflict = { paths: attempt.paths, head: current };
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

/** The result for a created worktree whose setup failed. */
function failedSetupWorktree(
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

/** Removes a created worktree that is being abandoned. */
async function discardCreatedWorktree(
  repoRoot: string,
  wtPath: string,
): Promise<void> {
  await reapGateProcesses(wtPath);
  await git(repoRoot, ["worktree", "remove", "--force", wtPath], {
    allowFail: true,
  });
  if (fs.existsSync(wtPath)) {
    fs.rmSync(wtPath, { recursive: true, force: true });
  }
  await git(repoRoot, ["worktree", "prune"], { allowFail: true });
}

/** A repo whose task branch and start point are resolved by read-only checks. */
interface ResolvedRepoStart {
  paths: GoalPaths;
  slug: string;
  repo: Repo;
  branch: string;
  startSha: string;
  startPoint: string;
  mergeGoal: boolean;
  baseFallback?: Omit<BaseFallback, "repoRoot">;
}

/** A repo whose task branch cannot start: a needed branch is missing. */
interface UnresolvedRepoStart {
  paths: GoalPaths;
  slug: string;
  branch: string;
  branchPoint: string;
  error: string;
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
    ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
    ...(conflict ? { mergeConflict: conflict } : {}),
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

/** A task's per-repo outcomes, the singular fields aliasing the primary repo. */
function assembleEnsured(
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
  return {
    ...primary,
    ...(error === undefined ? {} : { error }),
    ...(failedSetup?.setup ? { setup: failedSetup.setup } : {}),
    repos,
    combinedPath,
  };
}

/** Ensures one worktree per repo through the backend that owns the project's trees. */
async function ensureBackendTaskWorktree(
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
    let startPoint = plan.startPoint;
    let conflict: WorktreeCreation["conflict"];
    if (plan.mergeGoal && entry.created === true) {
      await plan.repo.writeLock.runExclusive(async () => {
        // A continuation's creation merge re-reads the head it advances to,
        // exactly as the one-repo path does inside its creation lock.
        const current = await integrationHead(runtime, plan.paths);
        startPoint = current;
        const attempt = await mergeRef(
          entry.path,
          current,
          plan.repo.identityEnv(),
          { leaveConflict: true },
        );
        if (!attempt.ok) conflict = { paths: attempt.paths, head: current };
      });
    }
    const created = entry.created === true;
    const setup = await ensureWorktreeSetup({
      commands: runtime.configs.repo.setup,
      cwd: entry.path,
    });
    if (setup && !setup.ok) {
      if (conflict) await abortInFlightMerge(entry.path);
      if (created)
        await discardCreatedWorktree(plan.paths.repoRoot, entry.path);
      repos.push(
        failedSetupWorktree(
          plan.paths.repoRoot,
          entry.path,
          entry.branch,
          created,
          startPoint,
          setup,
          plan.baseFallback,
        ),
      );
      continue;
    }
    repos.push({
      repoRoot: plan.paths.repoRoot,
      path: entry.path,
      branch: entry.branch,
      created,
      startPoint,
      setup,
      ...(plan.baseFallback ? { baseFallback: plan.baseFallback } : {}),
      ...(conflict ? { mergeConflict: conflict } : {}),
    });
  }
  return assembleEnsured(repos, tree.root);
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

/** Head of the task worktree; also used as the reviewer's diff head. */
export async function headSha(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
}

/**
 * Head and tree of one worktree. A head the caller already resolved costs one
 * rev-parse; otherwise both come from HEAD in one. A failure falls back to the
 * separate reads, keeping their original error text.
 */
export async function headTreePair(
  cwd: string,
  knownHead?: string,
): Promise<{ head: string; tree: string }> {
  if (knownHead !== undefined) {
    const res = await git(cwd, ["rev-parse", `${knownHead}^{tree}`], {
      allowFail: true,
    });
    if (res.code === 0 && res.stdout !== "") {
      return { head: knownHead, tree: res.stdout };
    }
  } else {
    const res = await git(cwd, ["rev-parse", "HEAD", "HEAD^{tree}"], {
      allowFail: true,
    });
    const [head, tree] = res.stdout.split("\n");
    if (res.code === 0 && head !== undefined && tree !== undefined) {
      return { head, tree };
    }
  }
  return { head: await headSha(cwd), tree: await treeSha(cwd) };
}
