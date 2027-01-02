/** Pure record-only predicates for plan-check completion and `not run` reasons. */

import { isOutageStop } from "../harness/fallback.js";
import { infraCause, stopDetail } from "./cause.js";
import { isExecutionReviewRecord } from "./execution-review-records.js";
import type { StepRecord } from "./types.js";

/** True when a plan-check record is a background follow-up review (not a boundary/wave-end check). */
export function isFollowUpReviewCheck(record: StepRecord): boolean {
  return record.planCheckOrigin === "follow-up-review";
}

/** True when a plan-check record delivered a valid report (not an outage or failed/empty turn). */
export function isCompletedPlanCheck(record: StepRecord): boolean {
  return (
    !isExecutionReviewRecord(record) &&
    record.outcome?.status === "done" &&
    record.outcome.planCheck !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  );
}

/** Why a plan-check record ended without a usable report (`not run`), or undefined for silent/completed records. */
export function planCheckNotRunReason(record: StepRecord): string | undefined {
  const stop = record.stop;
  if (
    stop?.kind === "infra" &&
    (isOutageStop(stop) || !record.outcome?.planCheck)
  )
    return infraCause(stop);
  if (stop?.kind === "refusal") return stopDetail(stop);
  if (record.outcome?.status === "failed") {
    return record.outcome.summary || "tech lead returned no report";
  }
  if (record.outcome?.status === "blocked") {
    return record.outcome.summary || "tech lead blocked";
  }
  if (record.outcome?.status === "done" && !record.outcome.planCheck) {
    return record.outcome.summary || "tech lead returned no report";
  }
  return undefined;
}
