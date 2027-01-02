/** PM holds as concern decisions, placed at their close time in record order. */

import type { ConcernHoldRef, State } from "./concern-disposition-types.js";
import { decideAt } from "./concern-state.js";

/** Applies one PM close; false when new evidence overtook it. An addressed or owned concern keeps that disposition. */
function applyClose(
  state: State,
  id: string,
  reason: string,
  closedAt: number,
): boolean {
  if (
    state.disposition?.kind === "addressed" ||
    state.disposition?.kind === "task"
  )
    return true;
  // A close names an already raised concern, so it covers the first raise
  // whatever the file's time says.
  const firstSeq = state.facts[0]?.seq;
  return decideAt(
    state,
    { id, kind: "dismissed", seq: state.derived.lastSeq, reason },
    (fact) =>
      fact.seq === firstSeq ||
      Date.parse(fact.record.endedAt ?? fact.record.startedAt) <= closedAt,
  );
}

/**
 * PM holds: a closed hold dismisses what was raised before it closed; a bare
 * pass hold sends it on. Returns the names of closes new evidence overtook.
 */
export function applyHolds(
  states: Map<string, State>,
  holds: readonly ConcernHoldRef[],
  resolve: (ref: string) => readonly string[],
): Set<string> {
  const overtaken = new Set<string>();
  for (const hold of holds) {
    for (const id of resolve(hold.steer)) {
      const state = states.get(id);
      if (!state) continue;
      if (hold.closed) {
        const closedAt =
          hold.closedAt === undefined ? Infinity : Date.parse(hold.closedAt);
        if (!applyClose(state, id, hold.closed, closedAt))
          overtaken.add(hold.steer);
      } else if (!state.disposition) {
        state.disposition = {
          id,
          kind: "architect",
          seq: state.derived.lastSeq,
        };
      }
    }
  }
  return overtaken;
}
