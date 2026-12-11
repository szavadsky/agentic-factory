/**
 * The upscope remainder concern: when a task that raised an upscope reaches
 * landing (merge attempt or spike finish), the kernel writes what remains
 * beyond its seam as one blocking `upscope` concern — seam, evidence, branch
 * and head — for the PM concern route's fast path. Written once per raise
 * text: concern identity is kind + text, so a retry landing the same raise
 * records nothing new.
 */

import { git } from "../../core/git/exec.js";
import { upscopeRaised } from "../cause.js";
import { bySeq } from "../record.js";
import { scriptMeta } from "../record.js";
import { taskArchitect } from "../tasks.js";
import type { KernelRuntime, StepRecord, TaskFile } from "../types.js";
import { taskBranchName } from "../worktree.js";

/** The script step the remainder concern records under. */
export const UPSCOPE_CONCERN_STEP = "upscope-concern";

/**
 * The last agent record of `slug` in `round` that raised an upscope, if any.
 * An earlier-round raise is stale: a later round completed the remainder in
 * scope.
 */
export function upscopeRaiseOf(
  records: readonly StepRecord[],
  slug: string,
  round: number,
): StepRecord | undefined {
  return records
    .filter(
      (rec) =>
        rec.slug === slug &&
        rec.round === round &&
        rec.actor === "agent" &&
        rec.endedAt &&
        upscopeRaised(rec),
    )
    .sort(bySeq)
    .at(-1);
}

/** The remainder concern text for one raise: the slug's seam plus its evidence sentence. */
export function upscopeConcernText(slug: string, summary: string): string {
  return `upscope remainder for ${slug}: ${summary}`;
}

/** Each repo's task-branch head sha, in `runtime.repoPaths` order; a missing branch yields none for that repo. */
async function branchHeads(
  runtime: KernelRuntime,
  branch: string,
): Promise<string[]> {
  const paths =
    runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
  const heads: string[] = [];
  for (const repo of paths) {
    const res = await git(
      repo.repoRoot,
      ["rev-parse", "--verify", "--quiet", branch],
      { allowFail: true },
    );
    const head = res.stdout.trim();
    if (head) heads.push(head);
  }
  return heads;
}

/**
 * Records the upscope remainder for `task` when one of its agent turns
 * raised an upscope and no identical concern stands yet. Called at landing
 * so the follow-up decision follows review and merge, never precedes them.
 */
export async function recordUpscopeRemainder(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
): Promise<void> {
  const records = await runtime.store.listRecords();
  const raise = upscopeRaiseOf(records, task.slug, round);
  if (!raise) return;
  const summary = raise.outcome?.summary ?? "no summary";
  const text = upscopeConcernText(task.slug, summary);
  const recorded = records.some(
    (rec) =>
      rec.step === UPSCOPE_CONCERN_STEP &&
      rec.slug === task.slug &&
      rec.outcome?.concerns.some(
        (concern) => concern.kind === "upscope" && concern.text === text,
      ),
  );
  if (recorded) return;
  const branch = taskBranchName(runtime, task.slug);
  const heads = await branchHeads(runtime, branch);
  const evidence = `seam ${task.slug}; branch ${branch}; head ${heads.join(",") || "not recorded"}`;
  await runtime.store.appendRecord(
    scriptMeta(iteration, UPSCOPE_CONCERN_STEP, {
      slug: task.slug,
      round,
      architect: taskArchitect(task),
    }),
    {
      ok: true,
      outcome: {
        status: "done",
        summary: text,
        concerns: [
          { kind: "upscope", calibration: "architect", text, evidence },
        ],
        forward: [],
      },
    },
  );
}
