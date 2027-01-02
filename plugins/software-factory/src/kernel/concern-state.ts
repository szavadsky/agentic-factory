/**
 * Mutable per-identity derivation state shared by the disposition steps, and
 * the one rule for a decided (addressed or dismissed) concern, applied in
 * record order: a later raise with evidence the decision already covered, or
 * with none, adds to the count and the decision stands; new evidence reopens
 * the concern with that decision attached as `earlier`.
 */

import type { ConcernDisposition, State } from "./concern-disposition-types.js";

function seenEvidence(state: State): Set<string> {
  return new Set(state.facts.map((f) => f.evidenceKey));
}

export function isNewEvidence(
  evidenceKey: string,
  covered: ReadonlySet<string> | undefined,
): boolean {
  return evidenceKey !== "" && !covered?.has(evidenceKey);
}

export function markAddressed(
  state: State,
  factSeq: number,
  extra: Partial<ConcernDisposition> = {},
): void {
  state.disposition = {
    id: state.derived.id,
    kind: "addressed",
    seq: factSeq,
    factSeq,
    ...extra,
  };
  state.coveredEvidence = seenEvidence(state);
  state.followUpSlug = undefined;
  state.followUpSeq = undefined;
}

/** `markEvidence` is what the dismissing mark itself cited: seen, so not new. */
export function markDismissed(
  state: State,
  seq: number,
  reason: string,
  markEvidence = "",
): void {
  state.disposition = {
    id: state.derived.id,
    kind: "dismissed",
    seq,
    reason,
  };
  state.coveredEvidence = seenEvidence(state).add(markEvidence);
  state.followUpSlug = undefined;
  state.followUpSeq = undefined;
}

export function reopen(state: State, decision: ConcernDisposition): void {
  state.derived.earlier = decision;
  state.disposition = undefined;
  state.coveredEvidence = undefined;
}

/**
 * Applies a decision read from outside the record loop (task file, hold file,
 * follow-up verdict) at its place in record order: `covers` picks the raises
 * it was made on. New evidence raised since overtakes it: the decision is not
 * applied, only attached as `earlier` unless a later one stands.
 */
export function decideAt(
  state: State,
  decision: ConcernDisposition,
  covers: (fact: State["facts"][number]) => boolean,
): boolean {
  const covered = new Set<string>();
  let coveredSeq = -1;
  for (const fact of state.facts) {
    if (!covers(fact)) continue;
    covered.add(fact.evidenceKey);
    coveredSeq = Math.max(coveredSeq, fact.seq);
  }
  const overtaken = state.facts.some(
    (fact) => !covers(fact) && isNewEvidence(fact.evidenceKey, covered),
  );
  if (!overtaken) {
    state.disposition = decision;
    state.coveredEvidence = seenEvidence(state);
    return true;
  }
  const earlier = { ...decision, seq: Math.min(decision.seq, coveredSeq) };
  if (!state.disposition && (state.derived.earlier?.seq ?? -1) <= earlier.seq)
    state.derived.earlier = earlier;
  return false;
}

/** Whether no disposition stands, or the standing one still travels (follow-up pending, sent on). */
export function dispositionLeavesOpen(
  disposition: ConcernDisposition | undefined,
): boolean {
  return (
    disposition === undefined ||
    disposition.kind === "follow-up" ||
    disposition.kind === "plan-checker" ||
    disposition.kind === "architect" ||
    disposition.kind === "duplicate"
  );
}

/** A past decision as one phrase, for whoever judges the reopened concern. */
export function decisionText(decision: ConcernDisposition): string {
  const by = decision.slug ? ` by ${decision.slug}` : "";
  const why = decision.reason ? `: ${decision.reason}` : "";
  return `${decision.kind}${by}${why}`;
}
