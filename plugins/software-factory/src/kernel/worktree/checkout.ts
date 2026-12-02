/** Ref moves, base following, the integration checkout and the task-worktree sweep. */

import fs from "node:fs";
import path from "node:path";
import { isAncestor } from "../../core/git/commit.js";
import { GitError, git } from "../../core/git/exec.js";
import { canonicalPath } from "../../core/fs.js";
import type { Repo } from "../../core/git/repo.js";
import { parseWorktreeList } from "../../core/git/status.js";
import { reapGateProcesses } from "../gates.js";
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
import type { GoalPaths, KernelRuntime } from "../types.js";
import {
  goalWorktreeRoot,
  mergeScratchPath,
  mergeScratchRoot,
} from "./names.js";
import { sweepWorktrees } from "./sweep.js";
import type { MergeAttempt } from "./types.js";

type RepoSetRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repo" | "repos" | "repoPaths">> & {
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
  const res = await git(
    paths.repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    {
      allowFail: true,
    },
  );
  return res.code === 0;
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
  constructor(
    baseBranch: string,
    readonly paths: string[],
  ) {
    const named =
      paths.length > 0 ? paths.join(", ") : "git reported no unmerged paths";
    super(
      `base "${baseBranch}" conflicts with the integration branch in: ${named}; ` +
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
  const merge = await git(cwd, ["merge", "--no-edit", ref], {
    allowFail: true,
    env,
  });
  if (merge.code === 0) return { ok: true };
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
 * Restores the worktree at `cwd` to `commit`: any merge is aborted, tracked
 * files reset and untracked ones removed. The caller stops the timed-out
 * orphan first, so no live writer can land after the reset.
 */
export async function resetWorktreeToCommit(
  cwd: string,
  commit: string,
): Promise<void> {
  await abortInFlightMerge(cwd);
  await git(cwd, ["reset", "--hard", commit]);
  await git(cwd, ["clean", "-fd"]);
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
  storeConflicts: readonly StorePickConflict[] = [],
): Promise<void> {
  const { goalCheckout, repoRoot, integrationBranch } = runtime.paths;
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

  await runtime.repo.writeLock.runExclusive(async () => {
    if (await isAncestor(goalCheckout, head, base)) {
      await git(goalCheckout, ["merge", "--ff-only", base]);
      return;
    }
    const attempt = await mergeRef(
      goalCheckout,
      base,
      runtime.repo.identityEnv(),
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
      throw new BaseFollowConflictError(baseBranch, attempt.paths);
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
  if (!registered.includes(canonicalPath(goalCheckout))) {
    if (fs.existsSync(goalCheckout)) {
      await reapGateProcesses(goalCheckout);
      fs.rmSync(goalCheckout, { recursive: true, force: true });
    }
    if (await branchExists(runtime, integrationBranch)) {
      await git(repoRoot, ["worktree", "add", goalCheckout, integrationBranch]);
    } else {
      const checkout = await resolveCurrentCheckout(repoRoot);
      const startRef = checkout?.commit ?? runtime.configs.repo.baseBranch;
      await git(repoRoot, [
        "worktree",
        "add",
        "-b",
        integrationBranch,
        goalCheckout,
        startRef,
      ]);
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
    await reapGateProcesses(goalCheckout);
    await git(repoRoot, ["worktree", "remove", "--force", goalCheckout], {
      allowFail: true,
    });
    await git(repoRoot, ["worktree", "add", goalCheckout, integrationBranch]);
    if (recordedBase !== undefined) {
      await recordGoalBaseBranch(goalCheckout, recordedBase);
    }
  }
}

/**
 * Gives every sibling repo its `factory/<goal>` ref, so a task tree, its base
 * gates and a landing all find it. A missing ref (first launch, or deleted
 * since) is cut from the repo's current checkout commit, detached or not, as
 * the primary's is; the configured base branch serves only an unborn HEAD.
 */
export async function ensureSiblingGoalRefs(
  repoPaths: readonly GoalPaths[],
  baseBranch: string,
): Promise<void> {
  for (const sibling of repoPaths.slice(1)) {
    const ref = `refs/heads/${sibling.integrationBranch}`;
    const has = await git(
      sibling.repoRoot,
      ["rev-parse", "--verify", "--quiet", ref],
      { allowFail: true },
    );
    if (has.code === 0) continue;
    const checkout = await resolveCurrentCheckout(sibling.repoRoot);
    await git(sibling.repoRoot, [
      "branch",
      sibling.integrationBranch,
      checkout?.commit ?? baseBranch,
    ]);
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
  await removeMergeScratches(runtime);
  await sweepWorktrees(runtime);
  await ensureIntegrationCheckout(runtime, goalCheckout, integrationBranch);
  await ensureSiblingGoalRefs(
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
  await followBase(runtime, landing.conflicts);
}

/** Removes the merge scratch; the path when a directory was there to remove. */
export async function removeMergeScratch(
  runtime: RepoSetRuntime,
  paths: GoalPaths = runtime.paths,
): Promise<string | undefined> {
  const scratch = mergeScratchPath(runtime, paths);
  const existed = fs.existsSync(scratch);
  await reapGateProcesses(scratch);
  await repoFor(runtime, paths).writeLock.runExclusive(async () => {
    await git(paths.repoRoot, ["worktree", "remove", "--force", scratch], {
      allowFail: true,
    });
    await git(paths.repoRoot, ["worktree", "prune"], {
      allowFail: true,
    });
  });
  if (fs.existsSync(scratch))
    fs.rmSync(scratch, { recursive: true, force: true });
  return existed ? scratch : undefined;
}

/** Removes every merge scratch and root; returns the paths that existed. */
export async function removeMergeScratches(
  runtime: RepoSetRuntime,
): Promise<string[]> {
  const entries = runtime.repoPaths?.length
    ? runtime.repoPaths
    : [runtime.paths];
  const removed: string[] = [];
  for (const entry of entries) {
    const scratch = await removeMergeScratch(runtime, entry);
    if (scratch !== undefined) removed.push(scratch);
  }
  fs.rmSync(mergeScratchRoot(runtime), { recursive: true, force: true });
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
): Promise<string> {
  const scratch = mergeScratchPath(runtime, paths);
  if (await resetScratchInPlace(scratch, head)) return scratch;
  await removeMergeScratch(runtime, paths);
  fs.mkdirSync(path.dirname(scratch), { recursive: true });
  await repoFor(runtime, paths).writeLock.runExclusive(() =>
    git(paths.repoRoot, ["worktree", "add", "--detach", scratch, head]),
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
