/** Pure record predicates and derivations for the tech lead's execution review. */

import { isOutageStop } from "../harness/fallback.js";
import { infraCause, stopDetail } from "./cause.js";
import { isCountedRecord } from "./cause.js";
import { EXECUTION_REVIEW_APPLY_STEP, TECH_LEAD_STEP } from "./steps.js";
import type { PlanCheckOrigin, StepRecord } from "./types.js";
import { normalizeSlug } from "./types.js";

/** Origin stamped on the tech lead's review turns. */
export const EXECUTION_REVIEW_ORIGIN: PlanCheckOrigin = "execution-review";

/** Whether `record` is one of the tech lead's review turns (ended or still running). */
export function isExecutionReviewRecord(record: StepRecord): boolean {
  return (
    record.actor === "agent" &&
    record.step === TECH_LEAD_STEP &&
    record.planCheckOrigin === EXECUTION_REVIEW_ORIGIN
  );
}

/** Whether a review turn ended with a usable report (not an outage or failed/empty turn). */
export function isCompletedExecutionReview(record: StepRecord): boolean {
  return (
    isExecutionReviewRecord(record) &&
    record.endedAt !== undefined &&
    record.outcome?.status === "done" &&
    record.outcome.executionReview !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  );
}

/** Why an ended review record is `not run`, or undefined for a completed or running review. */
export function executionReviewNotRunReason(
  record: StepRecord,
): string | undefined {
  if (!isExecutionReviewRecord(record) || record.endedAt === undefined)
    return undefined;
  if (isCompletedExecutionReview(record)) return undefined;
  const stop = record.stop;
  if (stop?.kind === "infra")
    return isOutageStop(stop) || !record.outcome?.executionReview
      ? infraCause(stop)
      : undefined;
  if (stop?.kind === "refusal") return stopDetail(stop);
  if (stop?.kind === "cancelled") return "cancelled";
  if (stop?.kind === "truncated") return `truncated: ${stop.cause}`;
  if (record.outcome?.status === "failed")
    return record.outcome.summary || "tech lead returned no review";
  if (record.outcome?.status === "blocked")
    return record.outcome.summary || "tech lead blocked";
  if (record.outcome?.status === "done" && !record.outcome.executionReview)
    return record.outcome.summary || "tech lead returned no review";
  return "tech lead returned no review";
}

/** The cancel decision one completed review carries for `slug`, if any. */
export function executionReviewCancelInRecord(
  record: StepRecord,
  slug: string,
): { seq: number; reason: string } | undefined {
  if (!isCompletedExecutionReview(record)) return undefined;
  const target = normalizeSlug(slug);
  const entry = (record.outcome?.executionReview?.decisions ?? []).find(
    (decision) =>
      decision.decision === "cancel" && normalizeSlug(decision.slug) === target,
  );
  return entry ? { seq: record.seq, reason: entry.reason } : undefined;
}

/** Every task slug cancelled by a completed execution review, latest record wins. */
export function executionReviewCancels(
  records: readonly StepRecord[],
): Map<string, { seq: number; reason: string }> {
  const cancels = new Map<string, { seq: number; reason: string }>();
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  for (const record of sorted) {
    if (!isCompletedExecutionReview(record)) continue;
    for (const decision of record.outcome?.executionReview?.decisions ?? []) {
      if (decision.decision !== "cancel") continue;
      cancels.set(normalizeSlug(decision.slug), {
        seq: record.seq,
        reason: decision.reason,
      });
    }
  }
  return cancels;
}

/** Whether a follow-up script record marked `review` applied. */
export function executionReviewApplied(
  records: readonly StepRecord[],
  review: StepRecord,
): boolean {
  return records.some(
    (record) =>
      record.actor === "script" &&
      record.step === EXECUTION_REVIEW_APPLY_STEP &&
      record.endedAt !== undefined &&
      record.seq > review.seq,
  );
}

/** The newest ended execution review, completed or not. */
export function lastEndedExecutionReview(
  records: readonly StepRecord[],
): StepRecord | undefined {
  return [...records]
    .filter(
      (record) =>
        isExecutionReviewRecord(record) && record.endedAt !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
}

/** The newest completed execution review whose outcome carries the review. */
export function lastCompletedExecutionReview(
  records: readonly StepRecord[],
): StepRecord | undefined {
  return [...records]
    .filter(isCompletedExecutionReview)
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
}

/**
 * Record sequence of the tech lead's last look: the newer of the last ended
 * execution review (run or not run) and the last architect turn.
 */
export function lastLookSeq(records: readonly StepRecord[]): number {
  let seq = 0;
  for (const record of records) {
    if (isExecutionReviewRecord(record) && record.endedAt !== undefined) {
      seq = Math.max(seq, record.seq);
      continue;
    }
    if (
      record.actor === "agent" &&
      isCountedRecord(record) &&
      (record.step === "architect" || record.step === "subarchitect")
    ) {
      seq = Math.max(seq, record.seq);
    }
  }
  return seq;
}
