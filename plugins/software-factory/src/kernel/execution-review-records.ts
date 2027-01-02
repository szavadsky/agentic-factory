/** Records of the tech lead's execution reviews: which ran, what they cancelled, what is left to apply. */

import { isOutageStop } from "../harness/fallback.js";
import { isInterrupted } from "./cause.js";
import { EXECUTION_REVIEW_APPLY_STEP, TECH_LEAD_STEP } from "./steps.js";
import type { PlanCheckOrigin, StepRecord } from "./types.js";
import { normalizeSlug } from "./types.js";

/** Origin stamped on the tech lead's review turns. */
export const EXECUTION_REVIEW_ORIGIN: PlanCheckOrigin = "execution-review";

/** Whether `record` is one of his review turns, ended or still running. */
export function isExecutionReviewRecord(record: StepRecord): boolean {
  return (
    record.actor === "agent" &&
    record.step === TECH_LEAD_STEP &&
    record.planCheckOrigin === EXECUTION_REVIEW_ORIGIN
  );
}

/** Whether a review turn ended with a usable report. */
export function isCompletedExecutionReview(record: StepRecord): boolean {
  return (
    isExecutionReviewRecord(record) &&
    record.endedAt !== undefined &&
    record.outcome?.status === "done" &&
    record.outcome.executionReview !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  );
}

/** The tasks a completed review cancelled, each with his reason. */
export function reviewCancels(
  record: StepRecord,
): { slug: string; reason: string }[] {
  if (!isCompletedExecutionReview(record)) return [];
  return (record.outcome?.executionReview?.decisions ?? [])
    .filter(({ decision }) => decision === "cancel")
    .map(({ slug, reason }) => ({ slug: normalizeSlug(slug), reason }));
}

/** The newest completed review, as long as no record marks it applied. */
export function unappliedReview(
  records: readonly StepRecord[],
): StepRecord | undefined {
  const review = records.findLast(isCompletedExecutionReview);
  if (review === undefined) return undefined;
  const applied = records.some(
    (record) =>
      record.step === EXECUTION_REVIEW_APPLY_STEP && record.seq > review.seq,
  );
  return applied ? undefined : review;
}

/** His last look: the newest review, run or not run, or architect turn that was not cut off. */
export function lastLook(
  records: readonly StepRecord[],
): StepRecord | undefined {
  return records.findLast(
    (record) =>
      record.actor === "agent" &&
      record.endedAt !== undefined &&
      !isInterrupted(record) &&
      (isExecutionReviewRecord(record) ||
        record.step === "architect" ||
        record.step === "subarchitect"),
  );
}
