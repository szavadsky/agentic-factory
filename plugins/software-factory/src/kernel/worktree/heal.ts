/**
 * Reattaching a task worktree a crashed run left detached at its task branch
 * tip. Provenance is verified before anything moves: the path is the slug's
 * registered worktree, the detached commit is the task branch tip, no other
 * worktree holds the branch, and no merge or rebase is in flight. Anything
 * short of that proof leaves the worktree exactly as found. An attached
 * foreign branch is likewise left as found for the turn-end settle. It also settles, mechanically and at every turn end, a turn that ended on another branch onto its task branch (see settleTaskBranch).
 */

import fs from "node:fs";
import path from "node:path";
import { git } from "../../core/git/exec.js";
import { parseWorktreeEntries } from "../../core/git/status.js";
import { canonicalPath } from "../../core/fs.js";
import { logger } from "../../core/logger.js";
import type { AsyncMutex } from "../../core/mutex.js";
import type { HealOutcome, TaskWorktreeHeal } from "./types.js";

/** The refusal text naming slug, state and mismatch for one refusal. */
export function unhealableMessage(
  outcome: Extract<HealOutcome, { kind: "unhealable" }>,
): string {
  return `task "${outcome.slug}" worktree at ${outcome.path} is ${outcome.state}: ${outcome.reason}`;
}

async function revParse(cwd: string, ref: string): Promise<string | undefined> {
  const res = await git(cwd, ["rev-parse", ref], { allowFail: true });
  return res.code === 0 ? res.stdout.trim() : undefined;
}

/** True when a merge, cherry-pick or rebase is in flight in `wtPath`. */
async function operationInFlight(wtPath: string): Promise<boolean> {
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"]) {
    if ((await revParse(wtPath, ref)) !== undefined) return true;
  }
  const gitDir = (
    await git(wtPath, ["rev-parse", "--git-dir"], { allowFail: true })
  ).stdout.trim();
  if (gitDir === "") return false;
  const dir = path.resolve(wtPath, gitDir);
  return (
    fs.existsSync(path.join(dir, "rebase-merge")) ||
    fs.existsSync(path.join(dir, "rebase-apply")) ||
    fs.existsSync(path.join(dir, "sequencer"))
  );
}

/**
 * Heals `wtPath` onto `branch` when it sits detached at the branch tip.
 * Runs no lock of its own: the ensure path holds the repo write lock, and
 * the preflight path runs before dispatch, when no turn serves the tree.
 */
export async function healDetachedTaskWorktree(args: {
  repoRoot: string;
  wtPath: string;
  branch: string;
  slug: string;
}): Promise<HealOutcome> {
  const { repoRoot, wtPath, branch, slug } = args;
  const refuse = (state: string, reason: string): HealOutcome => ({
    kind: "unhealable",
    slug,
    path: wtPath,
    state,
    reason,
  });
  if (!fs.existsSync(wtPath)) return { kind: "absent" };
  if (canonicalPath(wtPath) === canonicalPath(repoRoot))
    return refuse(
      "the repository root itself",
      `expected the task worktree of "${slug}", never the operator checkout`,
    );
  const listing = await git(repoRoot, ["worktree", "list", "--porcelain"], {
    allowFail: true,
  });
  if (listing.code !== 0)
    return refuse(
      "unreadable worktree registration",
      "the worktree list cannot prove this path belongs to the repo",
    );
  const entries = parseWorktreeEntries(listing.stdout);
  const entry = entries.find(
    (candidate) => canonicalPath(candidate.path) === canonicalPath(wtPath),
  );
  // An unregistered path is not a task worktree; creation and the startup
  // sweep own it, and healing must not guess at its provenance.
  if (entry === undefined) return { kind: "absent" };
  const currentRes = await git(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  const current = currentRes.stdout.trim();
  if (currentRes.code !== 0 || current === "")
    return refuse("unreadable HEAD", "git cannot name the checked-out branch");
  if (current === branch) return { kind: "already" };
  if (current !== "HEAD") return { kind: "foreign", branch: current };
  const head = await revParse(wtPath, "HEAD");
  if (head === undefined)
    return refuse("unreadable HEAD", "git cannot read the detached commit");
  const state = `detached at ${head}`;
  const tip = await revParse(repoRoot, `refs/heads/${branch}`);
  if (tip === undefined)
    return refuse(
      state,
      `task branch "${branch}" does not exist, so the detached commit cannot be proven to be its tip`,
    );
  if (head !== tip)
    return refuse(
      state,
      `detached commit ${head} is not the tip ${tip} of task branch "${branch}"`,
    );
  const occupant = entries.find(
    (candidate) =>
      candidate.branch === `refs/heads/${branch}` &&
      canonicalPath(candidate.path) !== canonicalPath(wtPath),
  );
  if (occupant !== undefined)
    return refuse(
      state,
      `task branch "${branch}" is already checked out at ${occupant.path}`,
    );
  if (await operationInFlight(wtPath))
    return refuse(
      state,
      "a merge, cherry-pick or rebase is in flight; switching branches could disturb it",
    );
  const switched = await git(wtPath, ["switch", branch], { allowFail: true });
  if (switched.code !== 0)
    return refuse(
      state,
      `git switch refused: ${switched.stderr.trim().split("\n")[0] ?? "unknown error"}`,
    );
  const after = await git(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  if (
    after.stdout.trim() !== branch ||
    (await revParse(wtPath, "HEAD")) !== head
  )
    return refuse(
      `on branch "${after.stdout.trim()}" after a switch attempt`,
      `the heal did not land "${branch}" at ${head}; provenance is no longer certain`,
    );
  const heal: TaskWorktreeHeal = {
    slug,
    repoRoot,
    path: wtPath,
    branch,
    commit: head,
    priorState: state,
  };
  logger.info(
    `[factory] healed task worktree "${slug}": ${state} -> "${branch}" at ${head} (${wtPath})`,
  );
  return { kind: "healed", heal };
}

/**
 * The ensure seam's heal: the same probe under the repo write lock, shaped
 * for a worktree outcome. An absent, already-attached, or attached
 * foreign-branch tree is a no-op.
 */
export async function healExistingTaskWorktree(args: {
  writeLock: AsyncMutex;
  repoRoot: string;
  wtPath: string;
  branch: string;
  slug: string;
}): Promise<{
  healed?: TaskWorktreeHeal;
  error?: string;
  errorCauseKind?: "setup";
}> {
  const outcome = await args.writeLock.runExclusive(() =>
    healDetachedTaskWorktree(args),
  );
  if (outcome.kind === "healed") return { healed: outcome.heal };
  if (outcome.kind === "unhealable") {
    return {
      error: unhealableMessage(outcome),
      errorCauseKind: "setup",
    };
  }
  return {};
}

/** Collapse a failed git command into one line. */
function gitFailure(
  worktree: string,
  command: string,
  result: { stdout: string; stderr: string },
): string {
  const output = `${result.stderr} ${result.stdout}`
    .replace(/\s+/g, " ")
    .trim();
  return `git ${command} failed in ${worktree}: ${output || "no output"}`;
}

/**
 * Mechanically settles a turn that ended on another branch onto the task branch: fast-forwards the branch to HEAD when HEAD descends from it, else merges HEAD onto the branch. Runs at every turn end, no decider. Returns undefined once the branch has settled; otherwise the git failure text, which the caller records as the cause.
 */
export async function settleTaskBranch(
  worktree: string,
  taskBranch: string,
): Promise<string | undefined> {
  const currentRes = await git(
    worktree,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { allowFail: true },
  );
  if (currentRes.code !== 0)
    return gitFailure(worktree, "rev-parse --abbrev-ref HEAD", currentRes);
  const startRef = currentRes.stdout.trim();
  // Capture the starting position for restore: the branch name when
  // attached, or the sha when detached.
  const startShaRes = await git(worktree, ["rev-parse", "HEAD"], {
    allowFail: true,
  });
  const startSha =
    startShaRes.code === 0 ? startShaRes.stdout.trim() : undefined;
  const restoreRef = startRef !== "HEAD" ? startRef : startSha;
  if (startRef === taskBranch) return undefined;
  const ancestor = await git(
    worktree,
    ["merge-base", "--is-ancestor", taskBranch, "HEAD"],
    { allowFail: true },
  );
  if (ancestor.code === 0) {
    const forced = await git(worktree, ["branch", "-f", taskBranch, "HEAD"], {
      allowFail: true,
    });
    if (forced.code !== 0)
      return gitFailure(worktree, `branch -f ${taskBranch} HEAD`, forced);
    const checkedOut = await git(worktree, ["checkout", taskBranch], {
      allowFail: true,
    });
    if (checkedOut.code !== 0)
      return gitFailure(worktree, `checkout ${taskBranch}`, checkedOut);
    return undefined;
  }
  const headRes = await git(worktree, ["rev-parse", "HEAD"], {
    allowFail: true,
  });
  if (headRes.code !== 0)
    return gitFailure(worktree, "rev-parse HEAD", headRes);
  const sha = headRes.stdout.trim();
  const checkedOut = await git(worktree, ["checkout", taskBranch], {
    allowFail: true,
  });
  if (checkedOut.code !== 0)
    return gitFailure(worktree, `checkout ${taskBranch}`, checkedOut);
  const merged = await git(worktree, ["merge", "--no-edit", sha], {
    allowFail: true,
  });
  if (merged.code !== 0) {
    await git(worktree, ["merge", "--abort"], { allowFail: true });
    const restoreTarget = restoreRef ?? sha;
    await git(worktree, ["checkout", restoreTarget], { allowFail: true });
    return gitFailure(worktree, `merge --no-edit ${sha}`, merged);
  }
  return undefined;
}

/**
 * Settles every repo via {@link settleTaskBranch}, collecting each failure.
 * Returns the failures joined with `; `, or undefined when all settle.
 */
export async function settleTaskBranches(
  repos: readonly { path: string; branch: string }[],
): Promise<string | undefined> {
  const failures: string[] = [];
  for (const repo of repos) {
    const failure = await settleTaskBranch(repo.path, repo.branch);
    if (failure !== undefined)
      failures.push(
        `turn ended on another branch and does not settle onto the task branch in ${repo.path}: ${failure}`,
      );
  }
  return failures.length > 0 ? failures.join("; ") : undefined;
}
