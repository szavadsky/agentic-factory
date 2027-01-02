/**
 * The upscope remainder concern: when a task that raised an upscope reaches
 * landing (merge attempt or spike finish), the kernel writes what remains
 * beyond its seam as one blocking `upscope` concern — seam, evidence, branch
 * and head — for the PM concern route's fast path. Written once per raise
 * text: concern identity is kind + text, so a retry landing the same raise
 * records nothing new.
 */

import { git } from "../../core/git/exec.js";
import { oneLine } from "../../core/text.js";
import { flowOf } from "../flow-context-step.js";
import { frontTaskClass } from "../flow-context-front.js";
import { implementOutput } from "../output-kind.js";
import { scriptMeta } from "../record.js";
import { bySeq } from "../record-time.js";
import { isVerdictStep } from "../review.js";
import { revisionStart } from "../revision-start.js";
import { acceptedLastAgentUpscope } from "../standalone-escalation.js";
import { taskArchitect } from "../tasks.js";
import type {
  FlowDefinition,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "../types.js";
import { taskBranchName } from "../worktree.js";

/** The script step the remainder concern records under. */
export const UPSCOPE_CONCERN_STEP = "upscope-concern";

/**
 * The last agent record of `slug` in `round` that raised an upscope, if any.
 * Landing files only its own round's raise: a fix round carries an earlier
 * raise and re-raises it unless it completed the remainder. A raise from a
 * brief a later revision replaced is stale, so only records from the current
 * revision count.
 */
function upscopeRaiseOf(
  records: readonly StepRecord[],
  slug: string,
  round: number,
  revision: number,
): StepRecord | undefined {
  const mine = records.filter((rec) => rec.slug === slug);
  return mine
    .slice(revisionStart(revision, mine))
    .filter(
      (rec) =>
        rec.round === round &&
        rec.actor === "agent" &&
        rec.endedAt &&
        (rec.cause?.kind === "upscope" ||
          implementOutput.upscope(rec.outcome) !== undefined),
    )
    .sort(bySeq)
    .at(-1);
}

/**
 * The latest upscope raise of `slug` before `round` that no later productive
 * round closed: the open raise a fix round carries, so answering the findings
 * does not drop it. A productive `done` after the raise completed the
 * remainder, so it closes the raise.
 */
function openUpscopeRaiseOf(
  records: readonly StepRecord[],
  slug: string,
  round: number,
  flow: FlowDefinition,
  revision: number,
): StepRecord | undefined {
  // A conflict turn merges the integration head; its done answers no finding.
  const conflict = flow.on?.conflict?.id;
  const conflictOnly =
    conflict !== undefined && !flow.steps.some((step) => step.id === conflict);
  const productive = new Set(
    flow.steps
      .filter(
        (step) =>
          !isVerdictStep(step) && !(conflictOnly && step.id === conflict),
      )
      .map((step) => step.id),
  );
  const mine = records.filter((rec) => rec.slug === slug);
  const owned = mine.slice(revisionStart(revision, mine));
  const raise = owned
    .filter(
      (rec) =>
        rec.actor === "agent" &&
        rec.endedAt &&
        rec.round < round &&
        (rec.cause?.kind === "upscope" ||
          implementOutput.upscope(rec.outcome) !== undefined),
    )
    .sort(bySeq)
    .at(-1);
  if (raise === undefined) return undefined;
  const completed = mine.some(
    (rec) =>
      rec.actor === "agent" &&
      rec.endedAt &&
      rec.seq > raise.seq &&
      rec.round > raise.round &&
      productive.has(rec.step) &&
      implementOutput.isCompleted(rec.outcome),
  );
  return completed ? undefined : raise;
}

/** The open raise as `round <n>: <one-line summary>`, empty when none is open. */
export function openUpscopeRaiseText(
  records: readonly StepRecord[],
  slug: string,
  round: number,
  flow: FlowDefinition,
  revision: number,
): string {
  const raise = openUpscopeRaiseOf(records, slug, round, flow, revision);
  if (raise === undefined) return "";
  const summary =
    implementOutput.upscope(raise.outcome) ??
    raise.outcome?.summary ??
    raise.cause?.detail ??
    "no summary";
  return `round ${raise.round}: ${oneLine(summary)}`;
}

/** The remainder concern text for one raise: the slug's seam plus its evidence sentence. */
function upscopeConcernText(slug: string, summary: string): string {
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
  const raise =
    frontTaskClass(runtime, task) !== undefined
      ? acceptedLastAgentUpscope(
          records,
          task.slug,
          flowOf(runtime, task),
          task.revision,
        )
      : upscopeRaiseOf(records, task.slug, round, task.revision);
  if (!raise) return;
  const summary =
    implementOutput.upscope(raise.outcome) ??
    raise.outcome?.summary ??
    "no summary";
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
        concerns: [{ kind: "upscope", text, evidence }],
        forward: [],
      },
    },
  );
}
