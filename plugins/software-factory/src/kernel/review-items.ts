/** Numbered review items: structured findings first, then non-dismissed concerns. */

import { reviewOutput } from "./output-kind.js";
import type { Outcome, RecordedConcern } from "./types.js";

interface ReviewItem {
  /** 1-based position across findings then concerns, as replies name it. */
  position: number;
  finding?: string;
  concern?: RecordedConcern;
}

/** A review outcome's reply-order items: findings, then non-dismissed concerns. */
export function reviewItems(outcome: Outcome): ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const finding of reviewOutput.findingsOf(outcome))
    items.push({ position: items.length + 1, finding: finding.trim() });
  for (const concern of outcome.concerns) {
    if (concern.dismiss === "immaterial") continue;
    items.push({ position: items.length + 1, concern });
  }
  return items;
}

/** A recorded concern rendered as `[kind] text`, plus `(evidence)` when present. */
export function reviewConcernText(concern: RecordedConcern): string {
  const rendered = `[${concern.kind}] ${concern.text}`;
  return concern.evidence ? `${rendered} (${concern.evidence})` : rendered;
}

/** The concern at one numbered prior position; undefined for a finding. */
export function reviewConcernAt(
  outcome: Outcome,
  position: number,
): RecordedConcern | undefined {
  return reviewItems(outcome).find((item) => item.position === position)
    ?.concern;
}
