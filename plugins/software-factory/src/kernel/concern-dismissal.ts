/**
 * Concern dismissal: a review or adjudicate turn can mark a concern
 * `dismiss: immaterial` so it stops at the reviewer instead of travelling to
 * the PM, checker, architect or debt register. Dismissal is a disposition of
 * the concern identity (kind + normalized text): it applies wherever the
 * concern was raised, and a re-raise stays dismissed.
 */

import { recordedConcernId } from "../core/concerns.js";
import type { RecordedConcern, StepRecord } from "./types.js";

function isReviewRecord(rec: StepRecord): boolean {
  return (
    rec.step === "review" ||
    rec.step === "adjudicate" ||
    rec.outcome?.verdict !== undefined
  );
}

/** Latest dismissal seq per dismissed concern identity. */
interface DismissedIndex {
  byId: ReadonlyMap<string, number>;
}

/** Indexes every `dismiss: immaterial` mark in the record stream by concern identity. */
export function indexDismissals(
  records: readonly StepRecord[],
): DismissedIndex {
  const byId = new Map<string, number>();
  for (const rec of records) {
    if (!rec.outcome || !isReviewRecord(rec)) continue;
    for (const concern of rec.outcome.concerns) {
      if (concern.dismiss !== "immaterial") continue;
      const id = recordedConcernId(concern);
      byId.set(id, Math.max(byId.get(id) ?? -1, rec.seq));
    }
  }
  return { byId };
}

/**
 * True when this concern is a dismissal mark itself or its identity was
 * dismissed by any review/adjudicate record, whenever raised or by whom.
 */
export function isConcernDismissed(
  index: DismissedIndex,
  _rec: StepRecord,
  concern: RecordedConcern,
): boolean {
  if (concern.dismiss === "immaterial") return true;
  return index.byId.has(recordedConcernId(concern));
}
