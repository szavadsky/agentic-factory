/**
 * The one line a task's next author and reviewer get per goal change its
 * tree no longer carries. A clean merge is not second-guessed: the line
 * informs and never blocks, and a turn that carried it and kept or restored
 * the change settles it.
 */

import path from "node:path";
import type { GoalChangeNote } from "./flow-types.js";
import { IncompleteGitEvidenceError } from "./integrate/preservation-evidence.js";
import { qaReportOf } from "./qa.js";
import type { KernelRuntime, StepRecord } from "./types.js";
import { headSha, integrationHead, taskRepoWorktrees } from "./worktree.js";
import { lostGoalChanges } from "./worktree/lost-goal-changes.js";
import type { LostGoalChange } from "./worktree/types.js";

/** Changes one turn carries; the rest follow once these are settled. */
const MAX_CHANGES = 20;

/**
 * Whether a turn that carried a change settled it: an author delivered its
 * work with the tree as it chose, or a reviewer approved it. A reviewer that
 * sends the work back has not kept it, so the next author still gets the line.
 */
function settles(record: StepRecord): boolean {
  if (record.ok === false) return false;
  const verdict =
    qaReportOf(record.outcome)?.verdict ?? record.outcome?.verdict;
  if (verdict !== undefined)
    return verdict === "approve" || verdict === "accept";
  const status = record.outcome?.status;
  return status === "done" || status === "upscope";
}

/**
 * The unsettled goal changes of one task's worktrees, each against its own
 * goal head. Unreadable git evidence yields a line saying so.
 */
export async function goalChangeNote(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  slug: string,
  primaryWorktree: string,
): Promise<GoalChangeNote> {
  const settled = new Set(
    records.flatMap((record) =>
      record.slug === slug && settles(record) ? (record.goalChanges ?? []) : [],
    ),
  );
  const render = (vars: Record<string, string>) =>
    runtime.prompts
      .child({
        goal_path: "",
        goal_commit: "",
        evidence_error: "",
        ...vars,
      })
      .render("goal-change-note")
      .trim();
  const note: GoalChangeNote = { changes: [], lines: [] };
  const trees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  for (const { paths, path: worktree } of trees) {
    const prefix = trees.length > 1 ? `${path.basename(paths.repoRoot)}/` : "";
    let lost: LostGoalChange[];
    try {
      lost = await lostGoalChanges(
        worktree,
        await integrationHead(runtime, paths),
        await headSha(worktree),
      );
    } catch (error) {
      if (!(error instanceof IncompleteGitEvidenceError)) throw error;
      note.lines.push(
        render({
          evidence_error: `${prefix}${error.message}`.replace(/\s+/g, " "),
        }),
      );
      continue;
    }
    for (const { path: lostPath, commit } of lost) {
      if (note.changes.length === MAX_CHANGES) break;
      const change = `${commit} ${prefix}${lostPath}`;
      if (settled.has(change)) continue;
      note.changes.push(change);
      note.lines.push(
        render({
          goal_path: `${prefix}${lostPath}`,
          goal_commit: commit.slice(0, 10),
        }),
      );
    }
  }
  return note;
}
