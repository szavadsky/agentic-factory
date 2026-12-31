/** Crash recovery for a landing's move journal and pre-journal merge records. */

import path from "node:path";
import { isAncestor } from "../../core/git/commit.js";
import { git } from "../../core/git/exec.js";
import { makeCause } from "../cause.js";
import { bySeq } from "../record-time.js";
import type {
  KernelRuntime,
  RecordEnd,
  StepRecord,
  TaskFile,
} from "../types.js";
import { integrationHead, removeMergeScratches } from "../worktree.js";
import {
  findPathsForMove,
  refState,
  rollbackRefMoves,
} from "./landing-journal.js";
import {
  IntegrationMovedError,
  recordMerge,
  refMoveAndSync,
  syncCheckout,
} from "./merge.js";
import type { RollbackResult } from "./types.js";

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
