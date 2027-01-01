/** PM holds as concern decisions, placed at their close time in record order. */

import type { ConcernHoldRef, State } from "./concern-disposition-types.js";
import { decideAt } from "./concern-state.js";
import type { StepRecord } from "./types.js";

/** Applies one PM close; false when new evidence overtook it. An addressed or owned concern keeps that disposition. */
function applyClose(
  state: State,
  id: string,
  reason: string,
  cutoff: number,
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
      Date.parse(fact.record.endedAt ?? fact.record.startedAt) <= cutoff,
  );
}

/** PM turn start: the start of the latest PM step starting at or before the close. */
function pmTurnStart(
  records: readonly StepRecord[],
  closedAt: number,
): number | undefined {
  let start: number | undefined;
  for (const record of records) {
    if (record.step !== "pm" || record.actor !== "agent") continue;
    const startedAt = Date.parse(record.startedAt);
    if (Number.isNaN(startedAt)) continue;
    const endedAt =
      record.endedAt === undefined ? undefined : Date.parse(record.endedAt);
    if (startedAt > closedAt) continue;
    if (endedAt !== undefined && !(closedAt <= endedAt)) continue;
    if (start === undefined || startedAt > start) start = startedAt;
  }
  return start;
}

function closeCutoff(
  hold: ConcernHoldRef,
  records: readonly StepRecord[],
): number {
  const closedAt =
    hold.closedAt === undefined ? Infinity : Date.parse(hold.closedAt);
  return Number.isFinite(closedAt)
    ? (pmTurnStart(records, closedAt) ?? closedAt)
    : closedAt;
}

/**
 * PM holds: a closed hold dismisses what was raised before it closed; a bare
 * pass hold sends it on. Returns the names of closes new evidence overtook.
 */
export function applyHolds(
  states: Map<string, State>,
  holds: readonly ConcernHoldRef[],
  resolve: (ref: string) => readonly string[],
  records: readonly StepRecord[] = [],
): Set<string> {
  const overtaken = new Set<string>();
  for (const hold of holds) {
    for (const id of resolve(hold.steer)) {
      const state = states.get(id);
      if (!state) continue;
      if (hold.closed) {
        if (!applyClose(state, id, hold.closed, closeCutoff(hold, records)))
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
