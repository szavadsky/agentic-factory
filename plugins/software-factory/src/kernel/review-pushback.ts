/** Review dismissal marks: permanent immaterial dismissals and pushback agreements. */

import { recordedConcernId } from "../core/concerns.js";
import type { State } from "./concern-disposition-types.js";
import { concernIdentitiesForRecord } from "./concern-identities.js";
import { qaOutput, reviewOutput } from "./output-kind.js";
import { isVerdictStep } from "./review.js";
import { reviewConcernAt } from "./review-items.js";
import type { FlowDefinition, StepRecord } from "./types.js";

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
    review.slug !== undefined && reviewOutput.requestsChanges(review.outcome)
  );
}

function isPermanentDismissalSource(
  rec: StepRecord,
  flow?: FlowDefinition,
): boolean {
  if (flow) {
    const step = flow.steps.find((s) => s.id === rec.step);
    if (step) return isVerdictStep(step);
  }
  return reviewOutput.verdictOf(rec.outcome) !== undefined;
}

function isVerdictRecord(
  rec: StepRecord,
  verdictIds: ReadonlySet<string> | undefined,
): boolean {
  if (verdictIds) return verdictIds.has(rec.step);
  return (
    reviewOutput.verdictOf(rec.outcome) !== undefined ||
    qaOutput.qaReport(rec.outcome) !== undefined
  );
}

function isAnswerCandidate(
  rec: StepRecord,
  acceptance: StepRecord,
  nextVerdictSeq: number | undefined,
  productiveIds: ReadonlySet<string> | undefined,
): boolean {
  if (rec.seq <= acceptance.seq) return false;
  if (nextVerdictSeq !== undefined && rec.seq >= nextVerdictSeq) return false;
  if (!sameTaskRevision(rec, acceptance) || !isRoutedAgentTurn(rec))
    return false;
  if (
    reviewOutput.verdictOf(rec.outcome) !== undefined ||
    qaOutput.qaReport(rec.outcome) !== undefined
  )
    return false;
  if (rec.round <= acceptance.round) return false;
  return productiveIds === undefined || productiveIds.has(rec.step);
}

/**
 * The first routed productive agent turn answering `acceptance`: same slug and
 * revision, after the acceptance, in a later round than the acceptance, and
 * before the next verdict step record for the task. When `flow` is known, step
 * roles come from `flow.steps` via `isVerdictStep`; otherwise verdict records
 * are recognized from their outcome fields alone.
 */
export function answeringTurn(
  records: readonly StepRecord[],
  slug: string,
  acceptance: StepRecord | undefined,
  flow?: FlowDefinition,
): StepRecord | undefined {
  if (!acceptance || acceptance.slug !== slug) return undefined;
  const verdictIds = flow
    ? new Set(flow.steps.filter(isVerdictStep).map((s) => s.id))
    : undefined;
  const productiveIds = flow
    ? new Set(flow.steps.filter((s) => !isVerdictStep(s)).map((s) => s.id))
    : undefined;
  let nextVerdictSeq: number | undefined;
  for (const rec of records) {
    if (
      rec.seq <= acceptance.seq ||
      !sameTaskRevision(rec, acceptance) ||
      !isVerdictRecord(rec, verdictIds)
    )
      continue;
    if (nextVerdictSeq === undefined || rec.seq < nextVerdictSeq)
      nextVerdictSeq = rec.seq;
  }
  let answer: StepRecord | undefined;
  for (const rec of records) {
    if (!isAnswerCandidate(rec, acceptance, nextVerdictSeq, productiveIds))
      continue;
    if (answer === undefined || rec.seq < answer.seq) answer = rec;
  }
  return answer;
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
      reviewOutput.verdictOf(next.outcome) !== undefined,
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
  for (const reply of reviewOutput.repliesOf(answer.outcome)) {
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
  flowBySlug?: ReadonlyMap<string, FlowDefinition>,
): Map<string, number> {
  const permanent = new Map<string, number>();
  for (const rec of ordered) {
    const flow = rec.slug === undefined ? undefined : flowBySlug?.get(rec.slug);
    if (!rec.outcome || !isPermanentDismissalSource(rec, flow)) continue;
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
  flowBySlug?: ReadonlyMap<string, FlowDefinition>,
): ReviewDismissals {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  const agreed: AgreedDismissal[] = [];
  const agreedMarks = new Set<string>();
  for (const review of ordered) {
    if (!review.outcome || !asksForChanges(review)) continue;
    const slug = review.slug!;
    const answer = answeringTurn(ordered, slug, review, flowBySlug?.get(slug));
    if (!answer?.outcome || reviewOutput.replyCount(answer.outcome) === 0)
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
    permanent: permanentDismissals(ordered, agreedMarks, flowBySlug),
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
