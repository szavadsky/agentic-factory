/** Ref moves, checkout syncs and merge records shared by the land and recovery paths. */

import fs from "node:fs";
import type { CheckResult } from "../../core/checks/types.js";
import { GitError, git } from "../../core/git/exec.js";
import { newGateFailures } from "../gates.js";
import { bySeq } from "../record-time.js";
import { scriptMeta } from "../record.js";
import { taskArchitect } from "../tasks.js";
import type {
  Cause,
  GoalPaths,
  KernelRuntime,
  RecordEnd,
  StepRecord,
  TaskFile,
} from "../types.js";
import { removeMergeScratches, repoFor } from "../worktree.js";

/**
 * Moves a repo's stable goal checkout to a landed commit. A repo without a
 * goal checkout yet (a sibling the launch has not materialized) has nothing
 * to sync; the integration ref is the landing's authority.
 *
 * The caller MUST hold the repo's writeLock.
 */
async function resetCheckout(paths: GoalPaths, commit: string): Promise<void> {
  if (!fs.existsSync(paths.goalCheckout)) return;
  await git(paths.goalCheckout, ["reset", "--hard", commit]);
  await git(paths.goalCheckout, ["clean", "-fd"], {
    allowFail: true,
  });
}

export async function syncCheckout(
  runtime: KernelRuntime,
  commit: string,
  paths: GoalPaths = runtime.paths,
): Promise<void> {
  await repoFor(runtime, paths).writeLock.runExclusive(() =>
    resetCheckout(paths, commit),
  );
}

/** An outside commit moved the integration branch while the queue was building a merge. */
export class IntegrationMovedError extends Error {
  /** The cause detail, without the kind prefix the error message carries. */
  readonly detail: string;
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    const detail =
      `expected ${expected.slice(0, 10)}, found ${actual ? actual.slice(0, 10) : "a missing ref"}; ` +
      "an outside commit is on the integration branch and this merge left it untouched";
    super(`integration moved: ${detail}`);
    this.detail = detail;
    this.name = "IntegrationMovedError";
  }
}

async function moveRefUnlocked(
  paths: GoalPaths,
  commit: string,
  expected: string,
): Promise<void> {
  const ref = `refs/heads/${paths.integrationBranch}`;
  const res = await git(paths.repoRoot, ["update-ref", ref, commit, expected], {
    allowFail: true,
  });
  if (res.code === 0) return;
  const actual = await git(
    paths.repoRoot,
    ["rev-parse", "--verify", "--quiet", ref],
    { allowFail: true },
  );
  const found = actual.stdout.trim();
  // A refused update that still sees the expected value is a lock or git
  // failure, not an outside commit; keep git's own reason.
  if (found === expected) {
    throw new GitError(
      `update-ref ${ref} ${commit} ${expected}`,
      res.code,
      res.stderr,
      res.stdout,
    );
  }
  throw new IntegrationMovedError(expected, found);
}

/**
 * Moves one repo's integration ref only if it is still where the merge was
 * built from. An operator or rogue commit after that point must not be
 * overwritten: the merge fails loudly and the task records it.
 */
export async function refMove(
  runtime: KernelRuntime,
  commit: string,
  expected: string,
  paths: GoalPaths = runtime.paths,
): Promise<void> {
  await repoFor(runtime, paths).writeLock.runExclusive(() =>
    moveRefUnlocked(paths, commit, expected),
  );
}

/**
 * Moves the integration ref and resets/cleans the goal checkout under one
 * writeLock acquisition so a writeLock reader never sees the new head over the
 * old tree. `afterRefMove` runs inside that section, between the two steps; a
 * test uses it to hold the landing in its tear window.
 */
export async function refMoveAndSync(
  runtime: KernelRuntime,
  commit: string,
  expected: string,
  paths: GoalPaths = runtime.paths,
  afterRefMove?: () => Promise<void>,
): Promise<void> {
  await repoFor(runtime, paths).writeLock.runExclusive(async () => {
    await moveRefUnlocked(paths, commit, expected);
    await afterRefMove?.();
    await resetCheckout(paths, commit);
  });
}

export async function recordMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  end: RecordEnd,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(iteration, "merge", {
      slug: task.slug,
      round,
      architect: taskArchitect(task),
    }),
    end,
  );
}

/**
 * The last task-checks record that already judged `tree` under the current
 * inherited-failure set. Tree identity, not commit: the squash commit always
 * differs from the task tip. A gate-flake re-run that closed green counts —
 * the checks record carries the re-run result.
 */
export function judgedChecks(
  records: StepRecord[],
  slug: string,
  tree: string,
  preexisting: ReadonlySet<string>,
): StepRecord | undefined {
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.step === "checks" &&
        r.endedAt &&
        r.tree === tree &&
        r.checks !== undefined &&
        newGateFailures(r.checks, preexisting).length === 0,
    )
    .sort(bySeq)
    .at(-1);
}

/** Appends optional notes to a merge failure cause's detail. */
export function withMergeNotes(
  cause: Cause,
  notes: readonly string[] | undefined,
): Cause {
  if (!notes?.length) return cause;
  const note = `note: ${notes.join("; ")}`;
  return {
    ...cause,
    detail: cause.detail ? `${cause.detail}; ${note}` : note,
  };
}

/** Records a merge failure with optional notes and removes the scratch worktrees of `scratchSlot` (every slot when undefined). */
export async function failMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  cause: Cause,
  checks?: CheckResult[],
  testRuntimesFrom?: number,
  droppedDiff?: readonly string[],
  scratchSlot?: number,
  mergeNotes?: readonly string[],
): Promise<void> {
  await removeMergeScratches(runtime, scratchSlot);
  await recordMerge(runtime, task, iteration, round, {
    ok: false,
    cause: withMergeNotes(cause, mergeNotes),
    ...(checks ? { checks } : {}),
    ...(testRuntimesFrom !== undefined ? { testRuntimesFrom } : {}),
    ...(droppedDiff?.length ? { droppedDiff: [...droppedDiff] } : {}),
  });
}
