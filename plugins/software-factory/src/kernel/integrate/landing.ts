/** Multi-repo squash planning and crash recovery for the landing journal. */

import path from "node:path";
import fs from "node:fs";
import { commitAll, isAncestor } from "../../core/git/commit.js";
import { git } from "../../core/git/exec.js";
import { unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import { makeCause } from "../cause.js";
import { bySeq } from "../record.js";
import { landingCommitMessage } from "./landing-message.js";
import type {
  Cause,
  GoalPaths,
  KernelRuntime,
  RecordEnd,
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
import {
  failMerge,
  IntegrationMovedError,
  recordMerge,
  refMoveAndSync,
  syncCheckout,
} from "./merge.js";
import { failOnDroppedDiff } from "./preservation.js";
import type { LandingOutcome, MergePlan, MergeSquash } from "./types.js";

/** A repo's integration ref name; every repo of a goal carries the same name. */
function integrationRef(paths: GoalPaths): string {
  return `refs/heads/${paths.integrationBranch}`;
}

function repoPathsOf(runtime: KernelRuntime): readonly GoalPaths[] {
  return runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
}

/** The repo's goal paths for a journaled ref move, when known. */
function findPathsForMove(
  runtime: KernelRuntime,
  move: RefMovePlan,
): GoalPaths | undefined {
  return repoPathsOf(runtime).find(
    (paths) => path.resolve(paths.repoRoot) === path.resolve(move.repoRoot),
  );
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
      );
      return { kind: "failed" };
    }
    await removeMergeScratches(runtime, scratchSlot);
    return { kind: "finish" };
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
    },
  };
}

/** One ref's current value against its journaled from/to pair. */
async function refState(
  runtime: KernelRuntime,
  move: RefMovePlan,
): Promise<"from" | "to" | "outside"> {
  const paths = findPathsForMove(runtime, move);
  if (paths === undefined) return "outside";
  const current = await git(
    paths.repoRoot,
    ["rev-parse", "--verify", "--quiet", move.ref],
    { allowFail: true },
  );
  const actual = current.stdout.trim();
  if (actual === move.to) return "to";
  if (actual === move.from) return "from";
  return "outside";
}

/**
 * True when any planned ref move's `from` is no longer the integration ref's
 * current value (another landing published during preparation) or a planned
 * squash scratch tree no longer exists; the caller re-prepares on the new
 * head instead of publishing.
 */
export async function mergePlanStale(
  runtime: KernelRuntime,
  landing: MergePlan,
): Promise<boolean> {
  for (const move of landing.refMoves) {
    if ((await refState(runtime, move)) !== "from") return true;
  }
  return landing.squashes.some((squash) => !fs.existsSync(squash.scratch));
}

interface RollbackResult {
  rolledBack: RefMovePlan[];
  /** Refs a concurrent move put somewhere other than the journaled from/to. */
  conflicts: RefMovePlan[];
}

/** Moves every landed ref back to its journaled from value, compare-and-swap,
 * re-syncing the checkout under the same lock. */
export async function rollbackRefMoves(
  runtime: KernelRuntime,
  moves: readonly RefMovePlan[],
): Promise<RollbackResult> {
  const result: RollbackResult = { rolledBack: [], conflicts: [] };
  for (const move of moves) {
    const state = await refState(runtime, move);
    if (state === "from") continue;
    if (state === "outside") {
      result.conflicts.push(move);
      continue;
    }
    const paths = findPathsForMove(runtime, move);
    if (paths === undefined) {
      result.conflicts.push(move);
      continue;
    }
    try {
      await refMoveAndSync(runtime, move.from, move.to, paths);
      result.rolledBack.push(move);
    } catch (err) {
      if (!(err instanceof IntegrationMovedError)) throw err;
      result.conflicts.push(move);
    }
  }
  return result;
}

function rollbackDetail(result: RollbackResult, total: number): string {
  const parts = [
    `rolled back ${result.rolledBack.length} of ${total} ref move(s)`,
  ];
  if (result.conflicts.length > 0) {
    const names = result.conflicts.map((move) => path.basename(move.repoRoot));
    parts.push(`could not roll back ${names.join(", ")}`);
  }
  return parts.join("; ");
}

/** Seals a recovered journal record, clearing its moves so it is replayed once. */
async function closeJournalRecord(
  runtime: KernelRuntime,
  record: StepRecord,
  end: RecordEnd,
): Promise<void> {
  const name = path.basename(runtime.store.records.dir(record));
  await runtime.store.records.close(name, end);
}

async function recoverJournalMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  record: StepRecord,
  iteration: number,
  round: number,
  scratchSlot?: number,
): Promise<boolean> {
  const moves = record.refMoves ?? [];
  const states = await Promise.all(
    moves.map((move) => refState(runtime, move)),
  );
  const moved = moves.filter((_move, index) => states[index] === "to");
  const outside = moves.filter((_move, index) => states[index] === "outside");

  if (outside.length > 0) {
    const rollback = await rollbackRefMoves(runtime, moved);
    const detail = [
      `an outside commit moved ${outside.map((move) => path.basename(move.repoRoot)).join(", ")} during recovery`,
      rollbackDetail(rollback, moves.length),
      "task branches untouched",
    ].join("; ");
    await closeJournalRecord(runtime, record, {
      ok: false,
      cause: makeCause("integration-moved", detail),
      refMoves: [],
    });
    await removeMergeScratches(runtime, scratchSlot);
    return true;
  }

  if (moved.length === moves.length) {
    for (const move of moves) {
      const paths = findPathsForMove(runtime, move);
      if (paths !== undefined) {
        await syncCheckout(runtime, move.to, paths);
      }
    }
    await recordMerge(runtime, task, iteration, round, {
      ok: true,
      commit: record.commit ?? moves[0]!.to,
      refMoves: moves,
      cause: makeCause("note", "recovered merge after crash"),
    });
    return true;
  }

  const rollback = await rollbackRefMoves(runtime, moved);
  if (rollback.conflicts.length > 0) {
    await closeJournalRecord(runtime, record, {
      ok: false,
      cause: makeCause(
        "integration-moved",
        `${rollbackDetail(rollback, moves.length)}; task branches untouched`,
      ),
      refMoves: [],
    });
    await removeMergeScratches(runtime, scratchSlot);
    return true;
  }
  // A partial or pre-move crash leaves all refs at their old values; the next
  // merge attempt starts from those heads and rebuilds every squash.
  await closeJournalRecord(runtime, record, {
    stop: { kind: "infra", cause: "crash" },
    ok: false,
    cause: makeCause(
      "infra",
      `merge crashed mid-landing; ${rollbackDetail(rollback, moves.length)}; task branches untouched`,
    ),
    refMoves: [],
  });
  return true;
}

/** A merge start that carries a plan and did not succeed. */
function recoverableMergeStart(record: StepRecord): boolean {
  if (!record.commit || record.ok === true) return false;
  if (!record.endedAt) return true;
  return record.stop?.kind === "infra";
}

/** Completes a merge whose planned commit was recorded before the crash, for
 * records written before the ref-move journal. The parent check makes a stale
 * plan inert. */
async function recoverPlannedCommit(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  iteration: number,
  round: number,
): Promise<boolean> {
  const open = records
    .filter(
      (r) =>
        r.slug === task.slug &&
        r.step === "merge" &&
        r.refMoves === undefined &&
        recoverableMergeStart(r),
    )
    .sort(bySeq)
    .at(-1);
  if (!open?.commit) return false;
  const commit = open.commit;
  const exists = await git(
    runtime.paths.repoRoot,
    ["cat-file", "-e", `${commit}^{commit}`],
    { allowFail: true },
  );
  if (exists.code !== 0) return false;
  const head = await integrationHead(runtime);
  const already =
    commit === head || (await isAncestor(runtime.paths.repoRoot, commit, head));
  const parent = await git(
    runtime.paths.repoRoot,
    ["rev-parse", `${commit}^`],
    { allowFail: true },
  );
  const movable = parent.code === 0 && parent.stdout.trim() === head;
  if (!already && !movable) return false;
  if (movable) {
    try {
      await refMoveAndSync(runtime, commit, head);
    } catch (err) {
      if (!(err instanceof IntegrationMovedError)) throw err;
      // A failure record parks the task; the stale open record stays inert.
      await recordMerge(runtime, task, iteration, round, {
        ok: false,
        cause: makeCause("integration-moved", err.detail),
      });
      return true;
    }
  } else {
    await syncCheckout(runtime, head);
  }
  await recordMerge(runtime, task, iteration, round, {
    ok: true,
    commit,
    cause: makeCause("note", "recovered merge after crash"),
  });
  return true;
}

/** Replays a crashed landing's journal before any new merge starts: a complete
 * set of moves is recorded as landed, anything short of that is rolled back to
 * the old refs and the caller retries from there. Records written before the
 * journal keep the planned-commit recovery. */
export async function recoverOpenMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  iteration: number,
  round: number,
  scratchSlot?: number,
): Promise<boolean> {
  const journal = records
    .filter(
      (r) =>
        r.slug === task.slug &&
        r.step === "merge" &&
        r.refMoves !== undefined &&
        r.refMoves.length > 0 &&
        recoverableMergeStart(r),
    )
    .sort(bySeq)
    .at(-1);
  if (journal) {
    return recoverJournalMerge(
      runtime,
      task,
      journal,
      iteration,
      round,
      scratchSlot,
    );
  }
  return recoverPlannedCommit(runtime, task, records, iteration, round);
}
