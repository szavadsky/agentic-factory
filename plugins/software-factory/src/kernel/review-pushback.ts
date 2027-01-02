/** Review dismissal marks: every `dismiss: immaterial` mark, in record order, with a pushback agreement's reply as its reason. */

import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import type { State } from "./concern-disposition-types.js";
import { concernIdentitiesForRecord } from "./concern-identities.js";
import { raiseConcern } from "./concern-raises.js";
import { markDismissed } from "./concern-state.js";
import { outcomeCompleted, qaOutput, reviewOutput } from "./output-kind.js";
import { isVerdictStep } from "./review.js";
import { reviewConcernAt } from "./review-items.js";
import type { FlowDefinition, RecordedConcern, StepRecord } from "./types.js";

interface ReviewDismissal {
  /** The reviewer's concern entry carrying the mark. */
  mark: RecordedConcern;
  /** The author's reply when the mark agrees with a pushback, else `immaterial`. */
  reason: string;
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

function isPermanentDismissalSource(
  rec: StepRecord,
  flow?: FlowDefinition,
): boolean {
  if (flow) {
    const step = flow.steps.find((s) => s.id === rec.step);
    if (step) return isVerdictStep(step);
  }
  // Without the flow: a verdict or QA report marks an acceptance turn, and a
  // last call may end `do-not-integrate` without one. Ingest strips marks from
  // roles not offered them; older QA records still carry theirs.
  return isVerdictRecord(rec, undefined) || !outcomeCompleted(rec.outcome);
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

function collectAgreements(
  review: StepRecord,
  answer: StepRecord,
  nextReview: StepRecord,
  reasons: Map<string, string>,
): void {
  const byKey = new Map<string, Set<string>>();
  for (const reply of reviewOutput.repliesOf(answer.outcome)) {
    const concern = review.outcome
      ? reviewConcernAt(review.outcome, reply.finding)
      : undefined;
    if (!concern) continue;
    const ids = new Set(concernIdentitiesForRecord(review, concern));
    for (const mark of nextReview.outcome?.concerns ?? []) {
      if (mark.dismiss !== "immaterial") continue;
      if (
        !concernIdentitiesForRecord(nextReview, mark).some((id) => ids.has(id))
      )
        continue;
      const key = `${nextReview.seq}\u0000${recordedConcernId(mark)}`;
      const replies = byKey.get(key) ?? new Set<string>();
      const trimmed = reply.reply.trim();
      if (trimmed) replies.add(trimmed);
      byKey.set(key, replies);
    }
  }
  for (const [key, replies] of byKey) {
    reasons.set(key, [...replies].join("; "));
  }
}

/** Reply reasons of agreed pushbacks, keyed by dismissing record seq and mark id. */
function pushbackReasons(
  ordered: readonly StepRecord[],
  flowBySlug?: ReadonlyMap<string, FlowDefinition>,
): ReadonlyMap<string, string> {
  const agreed = new Map<string, string>();
  for (const review of ordered) {
    if (!review.outcome || !asksForChanges(review)) continue;
    const slug = review.slug!;
    const answer = answeringTurn(ordered, slug, review, flowBySlug?.get(slug));
    if (!answer?.outcome || reviewOutput.replyCount(answer.outcome) === 0)
      continue;
    const nextReview = agreeingReview(ordered, review, answer);
    if (!nextReview) continue;
    collectAgreements(review, answer, nextReview, agreed);
  }
  return agreed;
}

/** Every review dismissal mark, keyed by record seq, in record order. */
export function reviewDismissals(
  records: readonly StepRecord[],
  flowBySlug?: ReadonlyMap<string, FlowDefinition>,
): Map<number, ReviewDismissal[]> {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  const agreed = pushbackReasons(ordered, flowBySlug);
  const bySeq = new Map<number, ReviewDismissal[]>();
  for (const rec of ordered) {
    const flow = rec.slug === undefined ? undefined : flowBySlug?.get(rec.slug);
    if (!rec.outcome || !isPermanentDismissalSource(rec, flow)) continue;
    const dismissals: ReviewDismissal[] = [];
    for (const concern of rec.outcome.concerns) {
      if (concern.dismiss !== "immaterial") continue;
      dismissals.push({
        mark: concern,
        reason:
          agreed.get(`${rec.seq}\u0000${recordedConcernId(concern)}`) ||
          "immaterial",
      });
    }
    if (dismissals.length > 0) bySeq.set(rec.seq, dismissals);
  }
  return bySeq;
}

/**
 * Applies one record's dismissal marks. An addressed concern keeps that
 * decision. A mark on a concern nobody raised is its first report, so a
 * dismissed concern always exists with its evidence.
 */
export function applyReviewDismissals(
  states: Map<string, State>,
  rec: StepRecord,
  dismissals: readonly ReviewDismissal[],
  resolve: (ref: string) => readonly string[],
  visible: boolean,
): void {
  for (const { mark, reason } of dismissals) {
    const ids = resolve(recordedConcernId(mark));
    if (!ids.some((id) => states.has(id)))
      raiseConcern(states, rec, mark, visible);
    const evidence = normalizeConcernText(mark.evidence ?? "");
    for (const id of ids) {
      const state = states.get(id);
      if (!state) continue;
      if (state.disposition?.kind === "addressed")
        state.coveredEvidence?.add(evidence);
      else markDismissed(state, rec.seq, reason, evidence);
    }
  }
}
