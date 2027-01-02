/**
 * The merges a turn resolves in flight, one per conflicted repo: each runs in
 * its own task worktree under its own repo's identity and goal head.
 */
import path from "node:path";
import { isAncestor, stageAll } from "../core/git/commit.js";
import { hasConflictMarkers } from "../core/git/merge.js";
import { makeCause } from "./cause.js";
import { parkTask, recordBaseAdvance, taskMeta } from "./flow-meta.js";
import type { StepRun } from "./flow-state.js";
import type { PendingResolve, PendingTarget } from "./flow-types.js";
import { abortMerge, mergeHeadSha, prepareResolve } from "./merge-conflict.js";
import type { ResolveTarget } from "./merge-conflict-types.js";
import { gateScratchDirs } from "./gate-command.js";
import type { GoalPaths } from "./types.js";
import { headSha, headTreeTuple, taskTreeTuple } from "./worktree.js";

/** Every repo's creation merge left in flight, manifest repo first. */
export function creationConflicts(run: StepRun): PendingResolve[] {
  return run.ensured.repos.flatMap(({ repoRoot, mergeConflict }) =>
    mergeConflict
      ? [{ repo: path.basename(repoRoot), repoRoot, ...mergeConflict }]
      : [],
  );
}

function goalPathsOf(run: StepRun, repoRoot: string): GoalPaths {
  return (
    run.runtime.repoPaths.find(
      (paths) => path.resolve(paths.repoRoot) === path.resolve(repoRoot),
    ) ?? run.runtime.paths
  );
}

function pendingTargets(run: StepRun): PendingTarget[] {
  return (run.pendingResolve ?? []).map((pending) => {
    const entry = run.ensured.repos.find(
      (wt) => path.resolve(wt.repoRoot) === path.resolve(pending.repoRoot),
    );
    if (!entry)
      throw new Error(`no task worktree for repo ${pending.repoRoot}`);
    return {
      pending,
      worktree: entry.path,
      repoRoot: entry.repoRoot,
    };
  });
}

/** A repo's file as the turn and the park cause name it: prefixed by its repo in a multi-repo project. */
function repoFile(run: StepRun, repo: string, file: string): string {
  return run.ensured.repos.length > 1 ? `${repo}/${file}` : file;
}

/** Conflicted paths of the given merges, each prefixed by its repo in a multi-repo project. */
export function pendingPaths(
  run: StepRun,
  pending: readonly PendingResolve[],
): string[] {
  return pending.flatMap(({ repo, paths }) =>
    paths.map((file) => repoFile(run, repo, file)),
  );
}

/**
 * The per-repo merges a resolve step must settle: the conflicted primary
 * merge when present, then every conflicted sibling merge, each with its own
 * worktree, branch, integration head and conflict paths.
 */
export function resolveMergeTargets(run: StepRun): ResolveTarget[] {
  const targets: ResolveTarget[] = [];
  if (run.resolve) {
    const repo = path.basename(run.runtime.paths.repoRoot);
    targets.push({
      repo,
      repoRoot: run.runtime.paths.repoRoot,
      worktree: run.ensured.path,
      branch: run.ensured.branch,
      head: run.resolve.head,
      conflicts: run.resolve.conflicts,
    });
  }
  for (const pending of run.pendingResolve ?? []) {
    const entry = run.ensured.repos.find(
      (candidate) =>
        path.resolve(candidate.repoRoot) === path.resolve(pending.repoRoot),
    );
    if (!entry)
      throw new Error(`no task worktree for repo ${pending.repoRoot}`);
    targets.push({
      repo: pending.repo,
      repoRoot: pending.repoRoot,
      worktree: entry.path,
      branch: entry.branch,
      head: pending.head,
      conflicts: pending.paths,
    });
  }
  return targets;
}

/** Stages every pending merge; true when none still carries markers. */
export async function stagePendingMerges(run: StepRun): Promise<boolean> {
  const exclude = gateScratchDirs(run.runtime.configs.repo.gates);
  let clean = true;
  for (const { worktree } of pendingTargets(run)) {
    await stageAll(worktree, exclude, { allowFail: true });
    if ((await hasConflictMarkers(worktree)).length > 0) clean = false;
  }
  return clean;
}

export async function abortPendingMerges(run: StepRun): Promise<void> {
  for (const { worktree } of pendingTargets(run)) await abortMerge(worktree);
}

/**
 * The sibling repos' side of a resolve step: each merges its own fresh goal
 * head into its task worktree. A clean merge is already committed; a conflict
 * stays in flight as a pending merge for the turn; an unmergeable tree is an error.
 */
export async function prepareSiblingResolves(
  run: StepRun,
): Promise<
  | { kind: "pending"; pending: PendingResolve[] }
  | { kind: "error"; cause: string }
> {
  const pending: PendingResolve[] = [];
  for (const entry of run.ensured.repos.slice(1)) {
    const repoName = path.basename(entry.repoRoot);
    const prepared = await prepareResolve(
      run.runtime,
      entry.path,
      entry.mergeConflict,
      goalPathsOf(run, entry.repoRoot),
    );
    if (prepared.kind === "error")
      return { kind: "error", cause: `${repoName}: ${prepared.cause}` };
    if (prepared.kind === "conflict")
      pending.push({
        repo: repoName,
        repoRoot: entry.repoRoot,
        head: prepared.head,
        paths: prepared.conflicts,
      });
  }
  return { kind: "pending", pending };
}

/** The merges the turn completed must have landed and left no conflict behind, in every conflicted repo. */
export async function pendingMergeLanded(run: StepRun): Promise<boolean> {
  const unresolved: string[] = [];
  for (const { pending, worktree } of pendingTargets(run)) {
    const flagged = await hasConflictMarkers(worktree);
    const stillInFlight = await mergeHeadSha(worktree);
    let contains = false;
    try {
      contains = await isAncestor(
        worktree,
        pending.head,
        await headSha(worktree),
      );
    } catch {
      contains = false;
    }
    if (flagged.length === 0 && !stillInFlight && contains) continue;
    const files = flagged.length > 0 ? flagged : pending.paths;
    unresolved.push(
      ...(files.length > 0
        ? files.map((file) => repoFile(run, pending.repo, file))
        : [repoFile(run, pending.repo, "git reported no unmerged paths")]),
    );
  }
  if (unresolved.length === 0) {
    // A resolve turn's own record carries its commit; only a dev turn's merge needs the advance.
    if (!run.resolveStep) await recordPendingAdvance(run);
    return true;
  }
  await abortPendingMerges(run);
  await parkTask(
    run.runtime,
    taskMeta(run.task, run.state, run.iteration, run.flow),
    makeCause("base-conflict", unresolved.join(", ")),
    {
      step: run.step.id,
      ...(run.state.commit ? { commit: run.state.commit } : {}),
    },
  );
  return false;
}

async function recordPendingAdvance(run: StepRun): Promise<void> {
  const commit = await headSha(run.ensured.path);
  const tree = await taskTreeTuple(
    run.runtime,
    run.task.slug,
    run.ensured.path,
  );
  const needsHeadTree =
    run.resolveIsCreation ||
    run.resolveIsFirstTurn ||
    !run.records.some(
      (rec) =>
        rec.slug === run.task.slug &&
        rec.step === "base-advance" &&
        rec.endedAt,
    );
  const headTree = needsHeadTree
    ? await headTreeTuple(
        run.runtime,
        undefined,
        new Map(
          pendingTargets(run).map(({ repoRoot, pending }) => [
            repoRoot,
            pending.head,
          ]),
        ),
      )
    : undefined;
  await recordBaseAdvance(
    run.runtime,
    taskMeta(run.task, run.state, run.iteration, run.flow),
    commit,
    tree,
    headTree,
  );
}
