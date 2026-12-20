/** Ref moves, base following, the integration checkout and the task-worktree sweep. */

import fs from "node:fs";
import path from "node:path";
import { isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import {
  mergeConflictScanPaths,
  WorktreeConflictError,
  worktreeConflicts,
} from "../../core/git/merge.js";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { parseWorktreeList } from "../../core/git/status.js";
import { reapGateProcesses } from "../gates.js";
import { GATE_LEDGER_FILE } from "../gate-identity-ledger-types.js";
import {
  readGoalBaseBranch,
  recordGoalBaseBranch,
  resolveCurrentCheckout,
  resolveGoalFollowTarget,
} from "../goal-base.js";
import {
  hasStoreCommitTrailer,
  landStoreCommitsWithReport,
  type StorePickConflict,
} from "../store-backend.js";
import { addWorktree, branchExistsAt } from "./add.js";
import type { GoalPaths, KernelRuntime } from "../types.js";
import {
  goalWorktreeRoot,
  mergeScratchPath,
  mergeScratchRoot,
} from "./names.js";
import { ensureSiblingGoalCheckouts } from "./sibling-checkout.js";
import { pruneSweptWorktrees, sweepWorktrees } from "./sweep.js";
import { UnrelatedHistoriesError } from "./unrelated-history.js";
import { pruneLandedAndLeftoverGoalWorktrees } from "./goal-leftover-prune.js";
import type { MergeAttempt } from "./types.js";

type RepoSetRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repo" | "repos" | "repoPaths" | "target">> & {
    repo: Repo;
  };

export async function integrationHead(
  runtime: Pick<KernelRuntime, "paths">,
  paths: GoalPaths = runtime.paths,
): Promise<string> {
  const res = await git(paths.repoRoot, ["rev-parse", paths.integrationBranch]);
  return res.stdout.trim();
}

export async function branchExists(
  runtime: KernelRuntime,
  branch: string,
  paths: GoalPaths = runtime.paths,
): Promise<boolean> {
  return branchExistsAt(paths.repoRoot, branch);
}

export function repoFor(
  runtime: RepoSetRuntime,
  paths: GoalPaths = runtime.paths,
): Repo {
  const index =
    runtime.repoPaths?.findIndex(
      (entry) => path.resolve(entry.repoRoot) === path.resolve(paths.repoRoot),
    ) ?? -1;
  return runtime.repos?.[index] ?? runtime.repo;
}

/** Tree of HEAD, the no-progress component of a committed step. */
export async function treeSha(cwd: string): Promise<string> {
  const res = await git(cwd, ["rev-parse", "HEAD^{tree}"]);
  return res.stdout.trim();
}

export async function registeredWorktrees(
  runtime: KernelRuntime,
  paths: GoalPaths = runtime.paths,
): Promise<string[]> {
  const res = await git(paths.repoRoot, ["worktree", "list", "--porcelain"]);
  return parseWorktreeList(res.stdout);
}

/** A base advance that cannot merge cleanly into the integration branch. */
export class BaseFollowConflictError extends Error {
  /** `repoRoot` names the sibling whose follow conflicted; the primary leaves it out. */
  constructor(
    baseBranch: string,
    readonly paths: string[],
    readonly repoRoot?: string,
  ) {
    const named =
      paths.length > 0 ? paths.join(", ") : "git reported no unmerged paths";
    const repo = repoRoot === undefined ? "" : ` in repo ${repoRoot}`;
    super(
      `base "${baseBranch}" conflicts with the integration branch${repo} in: ${named}; ` +
        "the integration branch was left untouched — resolve the conflict on base and relaunch",
    );
    this.name = "BaseFollowConflictError";
  }
}

/** Clears a merge left in flight before it can block the next one; true when there was one. */
export async function abortInFlightMerge(cwd: string): Promise<boolean> {
  const mergeHead = await git(
    cwd,
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    { allowFail: true },
  );
  if (mergeHead.code !== 0) return false;
  await git(cwd, ["merge", "--abort"]);
  return true;
}

/** Rewinds a worktree onto `ref`, dropping any in-flight merge and untracked files. */
export async function reseedWorktree(
  worktree: string,
  ref: string,
): Promise<void> {
  await abortInFlightMerge(worktree);
  await git(worktree, ["reset", "--hard", ref]);
  await git(worktree, ["clean", "-fd"]);
}

/**
 * Merges `ref` into the checkout at `cwd`. A conflict aborts the merge so no
 * state is left behind and returns the unmerged paths; any other refusal
 * (merge.ff=only, unrelated histories) leaves no merge state either, and git's
 * own reason is the only diagnosis, so it is thrown. With `leaveConflict` a
 * conflict stays in progress (MERGE_HEAD plus unmerged paths) for the caller's
 * turn to resolve; only a non-conflict refusal still throws.
 */
export async function mergeRef(
  cwd: string,
  ref: string,
  env: Record<string, string> | undefined,
  opts?: { leaveConflict?: boolean },
): Promise<MergeAttempt> {
  const conflicts = await worktreeConflicts(
    cwd,
    await mergeConflictScanPaths(cwd, ref),
  );
  if (conflicts.unmerged.length > 0 || conflicts.markers.length > 0) {
    throw new WorktreeConflictError("merge", conflicts);
  }
  const merge = await git(cwd, ["merge", "--no-edit", ref], {
    allowFail: true,
    env,
  });
  if (merge.code === 0) return { ok: true };
  const unrelated =
    merge.code !== 0 &&
    (merge.stderr + merge.stdout).includes(
      "refusing to merge unrelated histories",
    );
  const unmerged = await git(cwd, ["diff", "--name-only", "--diff-filter=U"], {
    allowFail: true,
  });
  const paths = unmerged.stdout
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean)
    .sort();
  if (opts?.leaveConflict) {
    const head = await git(
      cwd,
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { allowFail: true },
    );
    if (head.code !== 0 && paths.length === 0) {
      if (unrelated) {
        throw new UnrelatedHistoriesError(
          `merge --no-edit ${ref}`,
          merge.code,
          merge.stderr,
          merge.stdout,
          cwd,
          ref,
        );
      }
      throw new GitError(
        `merge --no-edit ${ref}`,
        merge.code,
        merge.stderr,
        merge.stdout,
      );
    }
    return { ok: false, paths };
  }
  const inFlight = await abortInFlightMerge(cwd);
  if (!inFlight && paths.length === 0) {
    if (unrelated) {
      throw new UnrelatedHistoriesError(
        `merge --no-edit ${ref}`,
        merge.code,
        merge.stderr,
        merge.stdout,
        cwd,
        ref,
      );
    }
    throw new GitError(
      `merge --no-edit ${ref}`,
      merge.code,
      merge.stderr,
      merge.stdout,
    );
  }
  return { ok: false, paths };
}

/**
 * For callers that treat a guard refusal as an ordinary merge conflict
 * attempt: a {@link WorktreeConflictError} from {@link mergeRef} becomes a
 * failed {@link MergeAttempt}; anything else rethrows.
 */
export async function mergeRefOrConflict(
  cwd: string,
  ref: string,
  env: Record<string, string> | undefined,
): Promise<MergeAttempt> {
  try {
    return await mergeRef(cwd, ref, env);
  } catch (error) {
    if (!(error instanceof WorktreeConflictError)) throw error;
    return {
      ok: false,
      paths: [...error.conflicts.unmerged, ...error.conflicts.markers].sort(),
    };
  }
}

async function isStoreConflictFollow(
  goalCheckout: string,
  head: string,
  base: string,
  paths: readonly string[],
  storeConflicts: readonly StorePickConflict[],
): Promise<boolean> {
  if (storeConflicts.length === 0) return false;
  let onBase = false;
  for (const conflict of storeConflicts) {
    if (await isAncestor(goalCheckout, conflict.sha, base)) {
      onBase = true;
      break;
    }
  }
  if (!onBase) return false;
  const log = await git(
    goalCheckout,
    ["log", "--format=%B%x00", `${head}..${base}`],
    { stripNewline: false, allowFail: true },
  );
  if (log.code === 0) {
    const bodies = log.stdout.split("\0").filter((body) => body.trim() !== "");
    if (bodies.length > 0 && bodies.every(hasStoreCommitTrailer)) return true;
  }
  const conflictPaths = new Set(storeConflicts.flatMap((c) => c.paths));
  return paths.length > 0 && paths.every((p) => conflictPaths.has(p));
}

/**
 * Operator fixes on base never reach task worktrees unless the stable checkout
 * follows them. Fast-forward when the integration branch is behind; otherwise
 * a merge commit — never a rebase, because task branches and records name
 * integration commits. A conflict aborts the merge and leaves the ref where it
 * was, so the next launch tries again.
 */
async function followBase(
  runtime: KernelRuntime,
  paths: GoalPaths,
  repo: Repo,
  storeConflicts: readonly StorePickConflict[] = [],
): Promise<void> {
  const { goalCheckout, repoRoot, integrationBranch } = paths;
  const target = await resolveGoalFollowTarget(
    repoRoot,
    goalCheckout,
    integrationBranch,
    runtime.configs.repo.baseBranch,
  );
  if (!target) return;
  const { branch: baseBranch, commit: base } = target;
  const head = (await git(goalCheckout, ["rev-parse", "HEAD"])).stdout.trim();
  if (await isAncestor(goalCheckout, base, head)) return;

  await repo.writeLock.runExclusive(async () => {
    if (await isAncestor(goalCheckout, head, base)) {
      await git(goalCheckout, ["merge", "--ff-only", base]);
      return;
    }
    const attempt = await mergeRefOrConflict(
      goalCheckout,
      base,
      repo.identityEnv(),
    );
    if (!attempt.ok) {
      if (
        await isStoreConflictFollow(
          goalCheckout,
          head,
          base,
          attempt.paths,
          storeConflicts,
        )
      ) {
        return;
      }
      if (
        attempt.paths.length > 0 &&
        attempt.paths.every((p) => path.basename(p) === GATE_LEDGER_FILE)
      ) {
        const retry = await git(
          goalCheckout,
          ["merge", "--no-edit", "-X", "ours", base],
          {
            allowFail: true,
            env: repo.identityEnv(),
          },
        );
        if (retry.code === 0) return;
        await abortInFlightMerge(goalCheckout).catch(() => undefined);
      }
      throw new BaseFollowConflictError(
        baseBranch,
        attempt.paths,
        paths === runtime.paths ? undefined : repoRoot,
      );
    }
  });
}

/**
 * Creates (or recovers) the stable integration checkout. It is the only
 * worktree the merge queue moves; task worktrees are disposable.
 */
/** Creates the integration worktree from the current checkout, or recreates it on the wrong branch. */
async function ensureIntegrationCheckout(
  runtime: KernelRuntime,
  goalCheckout: string,
  integrationBranch: string,
): Promise<void> {
  const { repoRoot } = runtime.paths;
  const registered = (await registeredWorktrees(runtime)).map(canonicalPath);
  if (
    !registered.includes(canonicalPath(goalCheckout)) ||
    !fs.existsSync(goalCheckout)
  ) {
    if (await branchExists(runtime, integrationBranch)) {
      await addWorktree(repoRoot, goalCheckout, {
        branch: integrationBranch,
      });
    } else {
      const checkout = await resolveCurrentCheckout(repoRoot);
      const startRef = checkout?.commit ?? runtime.configs.repo.baseBranch;
      await addWorktree(repoRoot, goalCheckout, {
        branch: integrationBranch,
        startPoint: startRef,
      });
      if (checkout) {
        await recordGoalBaseBranch(goalCheckout, checkout.branch);
      }
    }
  }

  const current = await git(
    goalCheckout,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { allowFail: true },
  );
  if (current.code !== 0 || current.stdout.trim() !== integrationBranch) {
    const recordedBase = await readGoalBaseBranch(goalCheckout);
    await git(repoRoot, ["worktree", "remove", "--force", goalCheckout], {
      allowFail: true,
    });
    await addWorktree(repoRoot, goalCheckout, {
      branch: integrationBranch,
    });
    if (recordedBase !== undefined) {
      await recordGoalBaseBranch(goalCheckout, recordedBase);
    }
  }
}

/** Follows each sibling's base in turn; a conflict names the repo and the rest wait for the next launch. */
async function followSiblingBases(runtime: KernelRuntime): Promise<void> {
  const repoPaths = runtime.repoPaths ?? [];
  for (const [index, sibling] of repoPaths.entries()) {
    if (index === 0) continue;
    await followBase(runtime, sibling, runtime.repos?.[index] ?? runtime.repo);
  }
}

/**
 * Creates (or recovers) the stable integration checkout. It is the only
 * worktree the merge queue moves; task worktrees are disposable.
 */
export async function prepareIntegrationCheckout(
  runtime: KernelRuntime,
): Promise<void> {
  const { goalCheckout, integrationBranch } = runtime.paths;
  fs.mkdirSync(goalWorktreeRoot(runtime), { recursive: true });
  // Stale registrations from earlier fallbacks, crashes or external deletes must
  // be cleared before any ensure trusts registration as existence.
  for (const entry of runtime.repoPaths?.length
    ? runtime.repoPaths
    : [runtime.paths]) {
    await pruneSweptWorktrees(entry.repoRoot);
  }
  await removeMergeScratches(runtime);
  await sweepWorktrees(runtime);
  // Startup drops other landed goals' worktrees and unregistered leftovers.
  await pruneLandedAndLeftoverGoalWorktrees(runtime);
  await ensureIntegrationCheckout(runtime, goalCheckout, integrationBranch);
  await ensureSiblingGoalCheckouts(
    runtime.repoPaths ?? [],
    runtime.configs.repo.baseBranch,
  );
  // A crashed merge must not leave staged or conflicted state for the next launch.
  await git(goalCheckout, ["reset", "--hard", "HEAD"]);
  await git(goalCheckout, ["clean", "-fd"]);
  // The goal branch receives the store's writes before it follows the base: a
  // store write lands on both heads, so the merge sees one content, not two.
  const landing = await landStoreCommitsWithReport(runtime.paths, {
    store: runtime.store,
  });
  await followBase(runtime, runtime.paths, runtime.repo, landing.conflicts);
  await followSiblingBases(runtime);
}

/** Removes the merge scratch; the path when a directory was there to remove. */
export async function removeMergeScratch(
  runtime: RepoSetRuntime,
  paths: GoalPaths = runtime.paths,
  slot?: number,
): Promise<string | undefined> {
  const scratch = mergeScratchPath(runtime, paths, slot);
  const existed = fs.existsSync(scratch);
  await reapGateProcesses(scratch);
  await repoFor(runtime, paths).writeLock.runExclusive(async () => {
    await git(paths.repoRoot, ["worktree", "remove", "--force", scratch], {
      allowFail: true,
    });
  });
  if (fs.existsSync(scratch))
    fs.rmSync(scratch, { recursive: true, force: true });
  // Prune runs after the fallback removal, never before it: the registration only
  // becomes stale once its directory is gone.
  await pruneSweptWorktrees(paths.repoRoot);
  return existed ? scratch : undefined;
}

/** Removes every merge scratch and root; returns the paths that existed. */
export async function removeMergeScratches(
  runtime: RepoSetRuntime,
  slot?: number,
): Promise<string[]> {
  const entries = runtime.repoPaths?.length
    ? runtime.repoPaths
    : [runtime.paths];
  const removed: string[] = [];
  for (const entry of entries) {
    const scratch = await removeMergeScratch(runtime, entry, slot);
    if (scratch !== undefined) removed.push(scratch);
  }
  fs.rmSync(mergeScratchRoot(runtime, slot), {
    recursive: true,
    force: true,
  });
  for (const entry of entries) {
    await pruneSweptWorktrees(entry.repoRoot);
  }
  return removed;
}

/**
 * The merge scratch survives a landing so its setup does: the next merge resets
 * the same worktree in place, and `ensureWorktreeSetup` skips the install while
 * the lockfile is unchanged. Untracked gate artifacts stay with it, as they do
 * in a task worktree; tracked state is always the new head.
 */
export async function resetMergeScratch(
  runtime: RepoSetRuntime,
  head: string,
  paths: GoalPaths = runtime.paths,
  slot?: number,
): Promise<string> {
  const scratch = mergeScratchPath(runtime, paths, slot);
  if (await resetScratchInPlace(scratch, head)) return scratch;
  await removeMergeScratch(runtime, paths, slot);
  await repoFor(runtime, paths).writeLock.runExclusive(() =>
    addWorktree(paths.repoRoot, scratch, { detach: head }),
  );
  return scratch;
}

/** Resets a kept scratch to `head`; false when it is gone or no longer a worktree. */
async function resetScratchInPlace(
  scratch: string,
  head: string,
): Promise<boolean> {
  if (!fs.existsSync(scratch)) return false;
  await abortInFlightMerge(scratch);
  const res = await git(scratch, ["reset", "--hard", head], {
    allowFail: true,
  });
  return res.code === 0;
}
