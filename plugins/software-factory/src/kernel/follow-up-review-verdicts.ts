/**
 * Pure record-only derivation of tech-lead follow-up review verdicts and
 * missing-slug reminder findings. Kept independent of `concern-dispositions.ts`
 * so both `derive-task-facts.ts` and `concern-dispositions.ts` can read it
 * with no import cycle.
 */

import {
  executionReviewNotRunReason,
  isCompletedExecutionReview,
  isExecutionReviewRecord,
} from "./execution-review-records.js";
import type { FollowUpReviewVerdict } from "./follow-up-review-types.js";
import {
  isCompletedPlanCheck,
  planCheckNotRunReason,
} from "./plan-check-predicates.js";
import { bySeq } from "./record-time.js";
import { TECH_LEAD_STEP } from "./steps.js";
import { normalizeSlug, type StepRecord } from "./types.js";

function fallbackReason(rec: StepRecord): string {
  return isExecutionReviewRecord(rec)
    ? isCompletedExecutionReview(rec)
      ? "released by execution review"
      : (executionReviewNotRunReason(rec) ?? "execution review did not run")
    : (planCheckNotRunReason(rec) ?? "tech lead did not run");
}

function settleRecordVerdicts(
  rec: StepRecord,
  verdicts: Map<string, FollowUpReviewVerdict>,
): void {
  const named = rec.followUpReviewSlugs ?? [];
  const completed = isCompletedPlanCheck(rec);
  const bySlug = new Map(
    completed
      ? (rec.outcome?.planCheck?.followUpReviews ?? []).map((entry) => [
          normalizeSlug(entry.slug),
          entry,
        ])
      : [],
  );
  const fallback = fallbackReason(rec);
  for (const rawSlug of named) {
    const slug = normalizeSlug(rawSlug);
    const entry = bySlug.get(slug);
    if (entry !== undefined) {
      verdicts.set(slug, {
        action: entry.action,
        reason: entry.reason,
        seq: rec.seq,
      });
    } else {
      verdicts.set(slug, {
        action: "not-run",
        reason: completed ? "omitted from tech lead report" : fallback,
        seq: rec.seq,
      });
    }
  }
}

/**
 * The verdict one ended `techlead` record settled for each slug named in its
 * `followUpReviewSlugs`. A completed report contributes `keep`, `shrink`, or
 * `drop` for answered slugs and `not-run` for omitted ones; any other ended
 * record (`not run`, outage, failed, refused, empty report) releases all named
 * slugs as `not-run`. Latest settled record wins per slug so an outage retry's
 * final leg supersedes earlier outage legs for the same slug.
 */
export function followUpReviewVerdicts(
  records: readonly StepRecord[],
): Map<string, FollowUpReviewVerdict> {
  const verdicts = new Map<string, FollowUpReviewVerdict>();
  const sorted = [...records]
    .filter(
      (rec) =>
        rec.actor === "agent" &&
        rec.step === TECH_LEAD_STEP &&
        rec.endedAt !== undefined &&
        (rec.followUpReviewSlugs?.length ?? 0) > 0,
    )
    .sort(bySeq);
  for (const rec of sorted) {
    settleRecordVerdicts(rec, verdicts);
  }
  return verdicts;
}

/** The drop verdict one ended `techlead` record carries for `slug`, if any. */
export function followUpReviewDropInRecord(
  rec: StepRecord,
  slug: string,
): { seq: number; reason: string } | undefined {
  if (
    rec.actor !== "agent" ||
    rec.step !== TECH_LEAD_STEP ||
    rec.endedAt === undefined ||
    !isCompletedPlanCheck(rec)
  ) {
    return undefined;
  }
  const target = normalizeSlug(slug);
  const named = (rec.followUpReviewSlugs ?? []).some(
    (candidate) => normalizeSlug(candidate) === target,
  );
  if (!named) return undefined;
  const entry = (rec.outcome?.planCheck?.followUpReviews ?? []).find(
    (item) => normalizeSlug(item.slug) === target && item.action === "drop",
  );
  return entry ? { seq: rec.seq, reason: entry.reason } : undefined;
}

/** Every follow-up slug dropped by a completed `techlead` record. */
export function followUpReviewDrops(
  records: readonly StepRecord[],
): Map<string, { seq: number; reason: string }> {
  const drops = new Map<string, { seq: number; reason: string }>();
  for (const [slug, verdict] of followUpReviewVerdicts(records)) {
    if (verdict.action === "drop") {
      drops.set(slug, { seq: verdict.seq, reason: verdict.reason });
    }
  }
  return drops;
}

/** The tech lead's `shrink` instruction for `slug`, when the tech lead shrank it. */
export function followUpShrinkNote(
  records: readonly StepRecord[],
  slug: string,
): string | undefined {
  const verdict = followUpReviewVerdicts(records).get(normalizeSlug(slug));
  return verdict?.action === "shrink" ? verdict.reason : undefined;
}
