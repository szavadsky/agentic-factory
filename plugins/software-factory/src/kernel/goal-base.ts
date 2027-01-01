/** Current-checkout origin resolution and tracking for the goal branch. */

import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git/exec.js";
import { writeTextAtomic } from "../core/atomic-write.js";
import { readText } from "../core/records/io.js";
import type { BaseBranchProbe } from "./goal-base-types.js";

/**
 * Probes whether `baseBranch` exists in `repoRoot`. A missing branch is
 * distinct from an unknown outcome (missing repo root, empty commit, or a
 * nonzero git result other than exit code 1 with empty stderr), which carries
 * a reason instead of being conflated with a missing branch.
 */
export async function probeBaseBranch(
  repoRoot: string,
  baseBranch: string,
): Promise<BaseBranchProbe> {
  if (!fs.existsSync(repoRoot)) {
    return {
      kind: "unknown",
      reason: `repo root does not exist: ${repoRoot}`,
    };
  }
  const res = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}`],
    {
      allowFail: true,
    },
  );
  if (res.code === 0) {
    const commit = res.stdout.trim();
    if (!commit) {
      return {
        kind: "unknown",
        reason: `git rev-parse returned an empty commit for ${baseBranch}`,
      };
    }
    return { kind: "found", commit };
  }
  if (res.code === 1 && res.stderr.trim() === "") {
    return { kind: "missing" };
  }
  const stderr = res.stderr.trim();
  return {
    kind: "unknown",
    reason: stderr
      ? `git rev-parse failed for ${baseBranch} (exit ${res.code}): ${stderr}`
      : `git rev-parse failed for ${baseBranch} (exit ${res.code})`,
  };
}

export async function resolveBaseCommit(
  repoRoot: string,
  baseBranch: string,
): Promise<string | undefined> {
  const probe = await probeBaseBranch(repoRoot, baseBranch);
  return probe.kind === "found" ? probe.commit : undefined;
}

interface CurrentCheckout {
  /** Named branch currently checked out, or undefined on a detached HEAD. */
  branch: string | undefined;
  commit: string;
}

interface GoalBaseTarget {
  /** Branch name (or `"HEAD"` when detached) for reporting and follow errors. */
  branch: string;
  /** Commit the goal branch starts from or follows. */
  commit: string;
}

/**
 * The origin record lives in the goal worktree's own git dir, so two goals on
 * one repository never write shared state. A marker of `""` means the goal
 * branch was cut from a detached HEAD.
 */
const GOAL_BASE_FILE = "factory-base";

/** Goals created before the marker keep their origin in the shared config. */
function legacyGoalBaseKey(integrationBranch: string): string {
  return `branch.${integrationBranch}.factoryBase`;
}

/**
 * Current checkout branch and commit of `repoRoot` without modifying it.
 * Returns undefined only when HEAD has no commit yet (unborn branch).
 */
export async function resolveCurrentCheckout(
  repoRoot: string,
): Promise<CurrentCheckout | undefined> {
  const commitRes = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    { allowFail: true },
  );
  if (commitRes.code !== 0) return undefined;
  const commit = commitRes.stdout.trim();
  if (!commit) return undefined;
  const branchRes = await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : "";
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : undefined;
  return { branch, commit };
}

/** The goal worktree's own git dir, or undefined before that checkout exists. */
async function goalWorktreeGitDir(
  goalCheckout: string,
): Promise<string | undefined> {
  const res = await git(goalCheckout, ["rev-parse", "--absolute-git-dir"], {
    allowFail: true,
  });
  const dir = res.stdout.trim();
  return res.code === 0 && dir !== "" ? dir : undefined;
}

/**
 * The branch (or `""` for a detached HEAD) the goal branch was cut from, read
 * from the goal worktree. Undefined means no marker: the checkout is absent or
 * predates the marker, so callers fall back to the legacy config key.
 */
export async function readGoalBaseBranch(
  goalCheckout: string,
): Promise<string | undefined> {
  const dir = await goalWorktreeGitDir(goalCheckout);
  if (dir === undefined) return undefined;
  try {
    return (await readText(path.join(dir, GOAL_BASE_FILE))).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Records which branch (or detached HEAD as `""`) the goal branch was cut
 * from. The write goes into the goal worktree's git dir, never the shared
 * repository config, so concurrent goals cannot race on `.git/config`.
 */
export async function recordGoalBaseBranch(
  goalCheckout: string,
  branch: string | undefined,
): Promise<void> {
  const dir = await goalWorktreeGitDir(goalCheckout);
  if (dir === undefined) {
    throw new Error(
      `cannot record the goal base: ${goalCheckout} is not a git worktree`,
    );
  }
  await writeTextAtomic(path.join(dir, GOAL_BASE_FILE), `${branch ?? ""}\n`);
}

/** The pre-marker origin of a goal, read from the shared repository config. */
async function legacyGoalBaseBranch(
  repoRoot: string,
  integrationBranch: string,
): Promise<string | undefined> {
  const recorded = await git(
    repoRoot,
    ["config", "--local", "--get", legacyGoalBaseKey(integrationBranch)],
    { allowFail: true },
  );
  return recorded.code === 0 ? recorded.stdout.trim() : undefined;
}

/**
 * Resolves the branch and commit `integrationBranch` starts from (when absent)
 * or follows (when present). Returns undefined when the branch was cut from a
 * detached HEAD or its recorded origin branch no longer exists.
 */
export async function resolveGoalFollowTarget(
  repoRoot: string,
  goalCheckout: string,
  integrationBranch: string,
  configuredBaseBranch: string,
): Promise<GoalBaseTarget | undefined> {
  const integrationCommit = await resolveBaseCommit(
    repoRoot,
    integrationBranch,
  );
  if (!integrationCommit) {
    const current = await resolveCurrentCheckout(repoRoot);
    if (!current) return undefined;
    return { branch: current.branch ?? "HEAD", commit: current.commit };
  }
  const recorded =
    (await readGoalBaseBranch(goalCheckout)) ??
    (await legacyGoalBaseBranch(repoRoot, integrationBranch));
  if (recorded === undefined) {
    const commit = await resolveBaseCommit(repoRoot, configuredBaseBranch);
    return commit ? { branch: configuredBaseBranch, commit } : undefined;
  }
  if (recorded === "") return undefined;
  const commit = await resolveBaseCommit(repoRoot, recorded);
  return commit ? { branch: recorded, commit } : undefined;
}
