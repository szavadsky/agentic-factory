/**
 * The review-reject strike budget settle and the reducer count through: one
 * strike per ended reject verdict keyed by `(revision, slug, step)`, parked
 * once strikes reach the step's bound. Settle counts over prior plus the
 * current record; the reducer over its owned window through the current
 * record's seq — the same filter, so the two windows cannot split.
 */
import { DEFAULT_REJECT_STRIKES } from "./reject-strikes-default.js";
import type { FlowStep, RejectStrikeScope, StepRecord } from "./types.js";

/** Whether the record spends a strike in this scope: ended, same key, rejected. */
function isRejectStrike(rec: StepRecord, scope: RejectStrikeScope): boolean {
  return (
    rec.endedAt !== undefined &&
    rec.slug === scope.slug &&
    rec.step === scope.step &&
    (rec.revision ?? 0) === scope.revision &&
    rec.outcome?.verdict === "reject" &&
    (scope.throughSeq === undefined || rec.seq <= scope.throughSeq)
  );
}

/**
 * The scope one record counts in: its own revision, slug and step, optionally
 * bounded to the seq prefix a reducer loop has reduced.
 */
export function strikeScopeFor(
  rec: StepRecord,
  throughSeq?: number,
): RejectStrikeScope {
  return {
    revision: rec.revision ?? 0,
    slug: rec.slug,
    step: rec.step,
    throughSeq,
  };
}

/** Strikes in the window: every ended reject verdict on the scope's key. */
export function countRejectStrikes(
  records: readonly StepRecord[],
  scope: RejectStrikeScope,
): number {
  let strikes = 0;
  for (const rec of records) {
    if (isRejectStrike(rec, scope)) strikes += 1;
  }
  return strikes;
}

/** Rejects the step's agent may issue before the task parks; default two. */
export function rejectStrikeLimit(
  step: Pick<FlowStep, "rejectStrikes">,
): number {
  return step.rejectStrikes ?? DEFAULT_REJECT_STRIKES;
}

/** Whether the strike count reaches the step's bound and parks. */
export function shouldParkOnReject(
  strikes: number,
  step: Pick<FlowStep, "rejectStrikes">,
): boolean {
  return strikes >= rejectStrikeLimit(step);
}
