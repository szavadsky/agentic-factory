/** Pure record-only predicates for plan-check completion and `not run` reasons. */

import { isOutageStop } from "../harness/fallback.js";
import { infraCause, stopDetail } from "./cause.js";
import { TECH_LEAD_STEP } from "./steps.js";
import type { StepRecord } from "./types.js";

/**
 * Whether a tech lead turn compared the plan with the repo. His execution
 * reviews do not, nor do the follow-up reviews in older records.
 */
export function isPlanCheck(record: StepRecord): boolean {
  return (
    record.actor === "agent" &&
    record.step === TECH_LEAD_STEP &&
    record.planCheckOrigin !== "execution-review" &&
    record.planCheckOrigin !== "follow-up-review"
  );
}

/** True when a plan-check record delivered a valid report (not an outage or failed/empty turn). */
export function isCompletedPlanCheck(record: StepRecord): boolean {
  return (
    record.outcome?.status === "done" &&
    record.outcome.planCheck !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  );
}

/** Why a tech lead turn, plan check or review, ended without a usable report (`not run`); undefined for a silent or completed record. */
export function techLeadNotRunReason(record: StepRecord): string | undefined {
  const report = record.outcome?.planCheck ?? record.outcome?.executionReview;
  const stop = record.stop;
  if (stop?.kind === "infra" && (isOutageStop(stop) || !report))
    return infraCause(stop);
  if (stop?.kind === "refusal") return stopDetail(stop);
  if (record.outcome?.status === "failed") {
    return record.outcome.summary || "tech lead returned no report";
  }
  if (record.outcome?.status === "blocked") {
    return record.outcome.summary || "tech lead blocked";
  }
  if (record.outcome?.status === "done" && !report) {
    return record.outcome.summary || "tech lead returned no report";
  }
  return undefined;
}
