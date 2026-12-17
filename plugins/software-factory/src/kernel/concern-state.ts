/** Mutable per-identity derivation state shared by the disposition steps. */

import type { ConcernDisposition, State } from "./concern-disposition-types.js";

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
  state.addressedSnapshot = new Set(state.facts.map((f) => f.evidenceKey));
  state.followUpSlug = undefined;
  state.followUpSeq = undefined;
  state.agreementDismissed = false;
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
