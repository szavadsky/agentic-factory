/**
 * The merged-code review's skip rule: a non-steer consult with no task landing
 * since the last successful codereview (goal start when none succeeded) records
 * a skip step instead of a codereview turn. The rule fails open: a merge record
 * naming a planned commit may have published it, so it counts as a landing even
 * when unsettled, as does an older one that may have published after that
 * review started; being wrong costs one redundant review.
 */
import { git } from "../core/git/exec.js";
import { recordedPackHashes } from "./boundary-context.js";
import type { ConsultContext } from "./boundary-types.js";
import { makeCause } from "./cause.js";
import { repoPathsOf } from "./integrate/landing-journal.js";
import { bySeq } from "./record-time.js";
import { scriptMeta } from "./record.js";
import type { StepRecord } from "./types.js";

/** Whether this consult is steer-triggered: an operator steer requires the review. */
function steerTriggered(context: ConsultContext): boolean {
  return (
    context.opts.launchReason === "steer" ||
    context.forArchitect.length > 0 ||
    context.forEpicArchitect.size > 0 ||
    context.steers.length > 0
  );
}

/** A completed turn of the codereview prompt; step ids are only unique per flow. */
function successfulCodereview(record: StepRecord): boolean {
  return (
    record.actor === "agent" &&
    record.prompt === "codereview" &&
    record.endedAt !== undefined &&
    record.outcome?.status === "done"
  );
}

/** A merge that landed, or planned a commit it may have published. */
function mayHaveLanded(record: StepRecord): boolean {
  return (
    record.step === "merge" &&
    (record.ok === true || record.commit !== undefined)
  );
}

/**
 * Whether a merge record older than `review` may have published after the review
 * read the code: sealed after the review started, or unsettled and no record of
 * its task landed. Unsettled is open, or closed as a crash with its plan intact
 * (recovery may still publish it; a rollback clears `refMoves`).
 */
function mayPublishAfter(
  record: StepRecord,
  review: StepRecord,
  records: readonly StepRecord[],
): boolean {
  if (record.endedAt !== undefined) {
    if (record.endedAt > review.startedAt) return true;
    if (record.stop?.kind !== "infra" || record.refMoves?.length === 0)
      return false;
  }
  return !records.some(
    (other) =>
      other.step === "merge" && other.ok === true && other.slug === record.slug,
  );
}

/**
 * Records and reports the skip when this codereview step may be skipped; returns
 * false when the configured review turn must run.
 */
export async function skipCodereview(
  context: ConsultContext,
): Promise<boolean> {
  if (steerTriggered(context)) return false;
  const records = [...context.records].sort(bySeq);
  const reviewed = records.findLastIndex(successfulCodereview);
  const review = records[reviewed];
  if (
    records.some(
      (record, i) =>
        mayHaveLanded(record) &&
        (i > reviewed ||
          (review !== undefined && mayPublishAfter(record, review, records))),
    )
  )
    return false;

  // Nothing landed since the review, so the newest landing is one it covered.
  const baseline =
    records.findLast((record) => record.step === "merge" && record.ok === true)
      ?.commit ??
    (
      await recordedPackHashes(
        context.runtime.store,
        context.records,
        context.iteration,
      )
    ).goalStartHash;
  if (baseline === undefined) return false;

  for (const { repoRoot, integrationBranch } of repoPathsOf(context.runtime)) {
    // Non-zero also for an unknown commit: an unresolvable baseline runs the review.
    const onBranch = await git(
      repoRoot,
      ["merge-base", "--is-ancestor", baseline, integrationBranch],
      { allowFail: true },
    );
    if (onBranch.code !== 0) continue;
    const since =
      review === undefined
        ? "goal start"
        : `the last successful codereview (record seq ${review.seq})`;
    await context.runtime.store.appendRecord(
      scriptMeta(context.iteration, "codereview-skip"),
      {
        ok: true,
        cause: makeCause(
          "note",
          `skipped: no task landing since ${since} (baseline ${baseline.slice(0, 10)})`,
        ),
      },
    );
    return true;
  }
  return false;
}
