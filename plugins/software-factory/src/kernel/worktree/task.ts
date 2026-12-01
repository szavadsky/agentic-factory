/** Creating and ensuring a task's worktree in every repo of the project. */

import fs from "node:fs";
import path from "node:path";
import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { SetupResult } from "../../core/checks/setup.js";
import { git } from "../../core/git/exec.js";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { reapGateProcesses } from "../gates.js";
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

/** Adds one repo's task worktree and, for a continuation, merges the head into it. */
async function createRepoWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
  repo: Repo,
  paths: GoalPaths,
  wtPath: string,
  branch: string,
  startSha: string,
  startPoint: string,
): Promise<WorktreeCreation> {
  if (fs.existsSync(wtPath)) {
    await reapGateProcesses(wtPath);
    fs.rmSync(wtPath, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  let current = startPoint;
  let conflict: WorktreeCreation["conflict"];
  await repo.writeLock.runExclusive(async () => {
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
    if (!task.base) return;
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
): TaskRepoWorktree {
  return {
    repoRoot,
    path: wtPath,
    branch,
    created: false,
    startPoint: branchPoint,
    error: `branch "${branchPoint}" does not exist`,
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
): TaskRepoWorktree {
  return {
    repoRoot,
    path: wtPath,
    branch,
    created,
    startPoint,
    setup,
    error: setup.error,
  };
}

/** Ensures one repo's worktree and runs the setup commands in it. */
async function ensureRepoWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
  repo: Repo,
  paths: GoalPaths,
): Promise<TaskRepoWorktree> {
  const branch = taskBranchName(runtime, task.slug);
  const wtPath = repoTaskWorktreePath(runtime, task.slug, paths);
  const branchPoint = task.base
    ? taskBranchName(runtime, task.base)
    : paths.integrationBranch;

  const branchPointExists = await branchExists(runtime, branchPoint, paths);
  if (!branchPointExists)
    return missingBranchWorktree(paths.repoRoot, wtPath, branch, branchPoint);
  const startSha = (
    await git(paths.repoRoot, ["rev-parse", branchPoint])
  ).stdout.trim();
  let startPoint = task.base ? await integrationHead(runtime, paths) : startSha;

  const registered = (await registeredWorktrees(runtime, paths)).map(
    canonicalPath,
  );
  let created = false;
  let conflict: WorktreeCreation["conflict"];
  if (!registered.includes(canonicalPath(wtPath))) {
    const worktree = await createRepoWorktree(
      runtime,
      task,
      repo,
      paths,
      wtPath,
      branch,
      startSha,
      startPoint,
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
    return failedSetupWorktree(
      paths.repoRoot,
      wtPath,
      branch,
      created,
      startPoint,
      setup,
    );
  }
  return {
    repoRoot: paths.repoRoot,
    path: wtPath,
    branch,
    created,
    startPoint,
    setup,
    ...(conflict ? { mergeConflict: conflict } : {}),
  };
}

/** A repo whose task branch is ready for its worktree. */
interface PreparedRepo {
  paths: GoalPaths;
  repo: Repo;
  branch: string;
  startPoint: string;
}

/** A repo whose task branch cannot start: its branch point is missing. */
interface MissingRepo {
  paths: GoalPaths;
  branch: string;
  branchPoint: string;
}

/**
 * Creates the repo's task branch at the kernel's start point when missing.
 * The parked branch of a continuation is never rewritten; only the new task
 * branch moves.
 */
async function prepareTaskBranch(
  runtime: KernelRuntime,
  task: TaskFile,
  index: number,
): Promise<PreparedRepo | MissingRepo> {
  const paths = runtime.repoPaths[index]!;
  const repo = runtime.repos[index]!;
  const branch = taskBranchName(runtime, task.slug);
  const branchPoint = task.base
    ? taskBranchName(runtime, task.base)
    : paths.integrationBranch;
  if (!(await branchExists(runtime, branchPoint, paths)))
    return { paths, branch, branchPoint };
  const startSha = (
    await git(paths.repoRoot, ["rev-parse", branchPoint])
  ).stdout.trim();
  const startPoint = task.base
    ? await integrationHead(runtime, paths)
    : startSha;
  await repo.writeLock.runExclusive(async () => {
    if (!(await branchExists(runtime, branch, paths))) {
      await git(paths.repoRoot, ["branch", branch, startSha]);
    }
  });
  return { paths, repo, branch, startPoint };
}

/** A task's per-repo outcomes, the singular fields aliasing the primary repo. */
function assembleEnsured(
  repos: TaskRepoWorktree[],
  combinedPath: string,
): EnsuredWorktree {
  const primary = repos[0]!;
  const failedSetup = repos.find((entry) => entry.setup && !entry.setup.ok);
  const error = repos.find((entry) => entry.error !== undefined)?.error;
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
): Promise<EnsuredWorktree> {
  const prepared: (PreparedRepo | MissingRepo)[] = [];
  for (let index = 0; index < runtime.repoPaths.length; index++) {
    prepared.push(await prepareTaskBranch(runtime, task, index));
  }
  const tree = await seam.backend.createTaskTree(seam.ctx, task);
  const repos: TaskRepoWorktree[] = [];
  for (const plan of prepared) {
    if (!("repo" in plan)) {
      repos.push(
        missingBranchWorktree(
          plan.paths.repoRoot,
          repoTaskWorktreePath(runtime, task.slug, plan.paths),
          plan.branch,
          plan.branchPoint,
        ),
      );
      continue;
    }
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
    if (task.base && entry.created === true) {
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
      repos.push(
        failedSetupWorktree(
          plan.paths.repoRoot,
          entry.path,
          entry.branch,
          created,
          startPoint,
          setup,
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
  const seam = taskTreeSeam(runtime);
  if (seam) return ensureBackendTaskWorktree(runtime, task, seam);
  const repos: TaskRepoWorktree[] = [];
  for (const [index, paths] of runtime.repoPaths.entries()) {
    repos.push(
      await ensureRepoWorktree(runtime, task, runtime.repos[index]!, paths),
    );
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
