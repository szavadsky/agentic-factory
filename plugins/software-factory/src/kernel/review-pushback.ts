/** Review dismissal marks: permanent immaterial dismissals and pushback agreements. */

import { recordedConcernId } from "../core/concerns.js";
import type { State } from "./concern-disposition-types.js";
import { concernIdentitiesForRecord } from "./concern-identities.js";
import { qaReportOf } from "./qa-report.js";
import { reviewConcernAt } from "./review-items.js";
import type { StepRecord } from "./types.js";

interface AgreedDismissal {
  /** Seq of the review record whose dismissal mark agrees with the reply. */
  seq: number;
  /** Concern identity the author disputed. */
  id: string;
  /** The author's reply text, preserved as the dismissal reason. */
  reason: string;
}

interface ReviewDismissals {
  /** Permanent `dismiss: immaterial` marks: identity -> latest review seq. */
  permanent: Map<string, number>;
  /** Reviewer agreements to tied pushbacks, grouped by agreeing review seq. */
  agreedAt: Map<number, AgreedDismissal[]>;
}

function isReviewRecord(rec: StepRecord): boolean {
  return (
    rec.step === "review" ||
    rec.step === "adjudicate" ||
    rec.outcome?.verdict !== undefined
  );
}

function isRoutedAgentTurn(rec: StepRecord): boolean {
  return (
    rec.actor === "agent" &&
    rec.endedAt !== undefined &&
    rec.outcome !== undefined &&
    rec.stop?.kind !== "truncated"
  );
}

function sameTaskRevision(a: StepRecord, b: StepRecord): boolean {
  return (
    a.slug !== undefined &&
    a.slug === b.slug &&
    (a.revision ?? 0) === (b.revision ?? 0)
  );
}

function asksForChanges(review: StepRecord): boolean {
  return (
    review.slug !== undefined &&
    isReviewRecord(review) &&
    (review.outcome?.verdict === "changes" ||
      review.outcome?.verdict === "reject")
  );
}

/** The author turn answering a review's change request: the first routed agent turn after it, in a later round, before the next same-task verdict. */
function replyAnswer(
  ordered: readonly StepRecord[],
  review: StepRecord,
): StepRecord | undefined {
  const nextVerdict = ordered.find(
    (next) =>
      next.seq > review.seq &&
      sameTaskRevision(next, review) &&
      (isReviewRecord(next) || qaReportOf(next.outcome)?.verdict !== undefined),
  );
  return ordered.find(
    (next) =>
      next.seq > review.seq &&
      (nextVerdict === undefined || next.seq < nextVerdict.seq) &&
      sameTaskRevision(next, review) &&
      isRoutedAgentTurn(next) &&
      !isReviewRecord(next) &&
      qaReportOf(next.outcome) === undefined &&
      next.round > review.round,
  );
}

/** The next review of the same step that judges the author's answer, across intervening rounds. */
function agreeingReview(
  ordered: readonly StepRecord[],
  review: StepRecord,
  answer: StepRecord,
): StepRecord | undefined {
  return ordered.find(
    (next) =>
      next.seq > answer.seq &&
      sameTaskRevision(next, answer) &&
      isRoutedAgentTurn(next) &&
      next.step === review.step &&
      next.outcome?.verdict !== undefined,
  );
}

function reviewDismissed(review: StepRecord, ids: readonly string[]): boolean {
  return (review.outcome?.concerns ?? []).some(
    (concern) =>
      concern.dismiss === "immaterial" &&
      concernIdentitiesForRecord(review, concern).some((id) =>
        ids.includes(id),
      ),
  );
}

function dismissedMarkIds(
  review: StepRecord,
  ids: ReadonlySet<string>,
): string[] {
  return (review.outcome?.concerns ?? [])
    .filter(
      (concern) =>
        concern.dismiss === "immaterial" &&
        concernIdentitiesForRecord(review, concern).some((id) => ids.has(id)),
    )
    .map((concern) => recordedConcernId(concern));
}

function collectAgreements(
  review: StepRecord,
  answer: StepRecord,
  nextReview: StepRecord,
): { agreed: AgreedDismissal[]; marks: string[] } {
  const byConcern = new Map<string, { ids: Set<string>; replies: string[] }>();
  const marks: string[] = [];
  for (const reply of answer.outcome?.replies ?? []) {
    const concern = review.outcome
      ? reviewConcernAt(review.outcome, reply.finding)
      : undefined;
    if (!concern) continue;
    const ids = new Set(concernIdentitiesForRecord(review, concern));
    if (!reviewDismissed(nextReview, [...ids])) continue;
    const id = recordedConcernId(concern);
    const entry = byConcern.get(id) ?? { ids, replies: [] };
    entry.replies.push(reply.reply.trim());
    byConcern.set(id, entry);
    for (const mark of dismissedMarkIds(nextReview, ids))
      marks.push(`${nextReview.seq}\u0000${mark}`);
  }
  const agreed = [...byConcern].map(([id, { replies }]) => ({
    seq: nextReview.seq,
    id,
    reason: [...new Set(replies)].filter(Boolean).join("; "),
  }));
  return { agreed, marks };
}

function permanentDismissals(
  ordered: readonly StepRecord[],
  agreedMarks: ReadonlySet<string>,
): Map<string, number> {
  const permanent = new Map<string, number>();
  for (const rec of ordered) {
    if (!rec.outcome || !isReviewRecord(rec)) continue;
    for (const concern of rec.outcome.concerns) {
      if (concern.dismiss !== "immaterial") continue;
      const id = recordedConcernId(concern);
      if (agreedMarks.has(`${rec.seq}\u0000${id}`)) continue;
      permanent.set(id, Math.max(permanent.get(id) ?? -1, rec.seq));
    }
  }
  return permanent;
}

/** Every review dismissal mark, split into permanent ones and agreed pushbacks. */
export function reviewDismissals(
  records: readonly StepRecord[],
): ReviewDismissals {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  const agreed: AgreedDismissal[] = [];
  const agreedMarks = new Set<string>();
  for (const review of ordered) {
    if (!review.outcome || !asksForChanges(review)) continue;
    const answer = replyAnswer(ordered, review);
    if (!answer?.outcome || (answer.outcome.replies?.length ?? 0) === 0)
      continue;
    const nextReview = agreeingReview(ordered, review, answer);
    if (!nextReview) continue;
    const found = collectAgreements(review, answer, nextReview);
    agreed.push(...found.agreed);
    for (const mark of found.marks) agreedMarks.add(mark);
  }
  const agreedAt = new Map<number, AgreedDismissal[]>();
  for (const entry of agreed) {
    const list = agreedAt.get(entry.seq) ?? [];
    list.push(entry);
    agreedAt.set(entry.seq, list);
  }
  return {
    permanent: permanentDismissals(ordered, agreedMarks),
    agreedAt,
  };
}

/** Applies the reviewer agreements at one record seq to the derived states. */
export function applyAgreedDismissals(
  states: Map<string, State>,
  seq: number,
  agreedAt: ReadonlyMap<number, readonly AgreedDismissal[]>,
  resolve: (ref: string) => readonly string[],
): void {
  for (const entry of agreedAt.get(seq) ?? []) {
    for (const id of resolve(entry.id)) {
      const state = states.get(id);
      if (!state) continue;
      if (
        state.disposition?.kind === "addressed" ||
        state.disposition?.kind === "task"
      )
        continue;
      state.disposition = {
        id,
        kind: "dismissed",
        seq,
        reason: entry.reason,
      };
      state.agreementDismissed = true;
    }
  }
}
