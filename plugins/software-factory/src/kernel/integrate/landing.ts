/** Multi-repo squash planning for the landing journal. */

import path from "node:path";
import { commitAll } from "../../core/git/commit.js";
import { git } from "../../core/git/exec.js";
import { unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import { makeCause } from "../cause.js";
import { landingCommitMessage } from "./landing-message.js";
import type {
  Cause,
  GoalPaths,
  KernelRuntime,
  RefMovePlan,
  StepRecord,
  TaskFile,
} from "../types.js";
import {
  branchExists,
  integrationHead,
  mergeScratchRoot,
  removeMergeScratches,
  repoFor,
  resetMergeScratch,
  taskBranchName,
} from "../worktree.js";
import { failMerge } from "./merge.js";
import { failOnDroppedDiff } from "./preservation.js";
import { repoPathsOf } from "./landing-journal.js";
import type { LandingOutcome, MergeSquash } from "./types.js";

/** A repo's integration ref name; every repo of a goal carries the same name. */
function integrationRef(paths: GoalPaths): string {
  return `refs/heads/${paths.integrationBranch}`;
}

/** A repo label only when the project has more than one: one-repo text stays unchanged. */
function repoDetail(
  runtime: KernelRuntime,
  paths: GoalPaths,
  detail: string,
): string {
  if (repoPathsOf(runtime).length <= 1) return detail;
  return `${path.basename(paths.repoRoot)}: ${detail}`;
}

async function aheadCount(
  repoRoot: string,
  head: string,
  branch: string,
): Promise<number> {
  const res = await git(repoRoot, [
    "rev-list",
    "--count",
    `${head}..${branch}`,
  ]);
  return Number(res.stdout.trim());
}

interface SquashedRepo {
  scratch: string;
  commit: string;
}

/** Squashes one changed repo's task branch into its prepared scratch. */
async function squashRepo(
  runtime: KernelRuntime,
  paths: GoalPaths,
  scratch: string,
  branch: string,
  message: string,
): Promise<SquashedRepo | { cause: Cause } | null> {
  const squash = await git(scratch, ["merge", "--squash", branch], {
    allowFail: true,
  });
  if (squash.code !== 0) {
    const conflicts = await unmergedFiles(scratch);
    if (conflicts.length > 0) {
      return {
        cause: makeCause(
          "conflict",
          repoDetail(runtime, paths, conflicts.join(", ")),
        ),
      };
    }
    const detail =
      squash.stderr.trim() ||
      squash.stdout.trim() ||
      `squash merge failed with exit code ${squash.code}`;
    return {
      cause: makeCause("merge-failed", repoDetail(runtime, paths, detail)),
    };
  }
  const staged = await git(scratch, ["diff", "--cached", "--quiet"], {
    allowFail: true,
  });
  // Commits that change nothing in this repo are not a landing: the repo is
  // left untouched, exactly like one whose branch never advanced.
  if (staged.code === 0) return null;
  try {
    const commit = await commitAll(repoFor(runtime, paths), scratch, message);
    if (commit === null) return null;
    return { scratch, commit };
  } catch (err) {
    return {
      cause: makeCause(
        "merge-failed",
        repoDetail(runtime, paths, errorMessage(err)),
      ),
    };
  }
}

/** Whether the task branch is ahead of the integration head in any repo; a missing branch counts, so the merge reports it. */
export async function taskBranchAhead(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<boolean> {
  const branch = taskBranchName(runtime, task.slug);
  for (const paths of repoPathsOf(runtime)) {
    if (!(await branchExists(runtime, branch, paths))) return true;
    const head = await integrationHead(runtime, paths);
    if ((await aheadCount(paths.repoRoot, head, branch)) > 0) return true;
  }
  return false;
}

/** Prepares a scratch in every repo and plans one squash per repo whose
 * branch is ahead of its head. A zero-ahead or empty-squash repo is judged
 * by the same preservation check (result = head); when every repo is
 * evidenced no-change the outcome is `finish` — except a committed spike,
 * whose report finishes through the flow finish action. `failed` = a
 * failure record is already written. */
export async function squashTaskBranches(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  records?: readonly StepRecord[],
  scratchSlot = 0,
): Promise<LandingOutcome> {
  const branch = taskBranchName(runtime, task.slug);
  const repos: { paths: GoalPaths; head: string; ahead: number }[] = [];
  for (const paths of repoPathsOf(runtime)) {
    if (!(await branchExists(runtime, branch, paths))) {
      await failMerge(
        runtime,
        task,
        iteration,
        round,
        makeCause(
          "merge-failed",
          repoDetail(runtime, paths, `branch "${branch}" does not exist`),
        ),
        undefined,
        undefined,
        undefined,
        scratchSlot,
      );
      return { kind: "failed" };
    }
    const head = await integrationHead(runtime, paths);
    const ahead = await aheadCount(paths.repoRoot, head, branch);
    repos.push({ paths, head, ahead });
  }

  const mergeNotes: string[] = [];
  const scratches = new Map<string, string>();
  for (const { paths, head } of repos) {
    scratches.set(
      paths.repoRoot,
      await resetMergeScratch(runtime, head, paths, scratchSlot),
    );
  }

  const message = await landingCommitMessage(runtime, task, records);
  const squashes: MergeSquash[] = [];
  for (const { paths, head, ahead } of repos) {
    const scratch = scratches.get(paths.repoRoot)!;
    const squashed =
      ahead > 0
        ? await squashRepo(runtime, paths, scratch, branch, message)
        : null;
    if (
      await failOnDroppedDiff(
        runtime,
        task,
        iteration,
        round,
        paths,
        head,
        branch,
        squashed,
        mergeNotes,
        scratchSlot,
      )
    )
      return { kind: "failed" };
    if (squashed === null) continue;
    if ("cause" in squashed) {
      await failMerge(
        runtime,
        task,
        iteration,
        round,
        squashed.cause,
        undefined,
        undefined,
        undefined,
        scratchSlot,
        mergeNotes,
      );
      return { kind: "failed" };
    }
    squashes.push({
      paths,
      scratch: squashed.scratch,
      head,
      commit: squashed.commit,
    });
  }
  if (squashes.length === 0) {
    if (task.kind === "spike" && task.nogit !== true) {
      await failMerge(
        runtime,
        task,
        iteration,
        round,
        makeCause(
          "no-progress",
          `task branch "${branch}" has no changes since dispatch`,
        ),
        undefined,
        undefined,
        undefined,
        scratchSlot,
        mergeNotes,
      );
      return { kind: "failed" };
    }
    await removeMergeScratches(runtime, scratchSlot);
    return { kind: "finish", ...(mergeNotes.length > 0 ? { mergeNotes } : {}) };
  }
  const refMoves: RefMovePlan[] = squashes.map((squash) => ({
    repoRoot: squash.paths.repoRoot,
    ref: integrationRef(squash.paths),
    from: squash.head,
    to: squash.commit,
  }));
  return {
    kind: "plan",
    plan: {
      squashes,
      gateCwd: mergeScratchRoot(runtime, scratchSlot),
      scratchSlot,
      refMoves,
      commit: squashes[0]!.commit,
      scratches,
      ...(mergeNotes.length > 0 ? { mergeNotes } : {}),
    },
  };
}
