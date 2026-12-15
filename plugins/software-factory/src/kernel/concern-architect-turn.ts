/**
 * The architect turn's disposition: a concern its pack showed exits at that
 * turn, except a failing-check concern, which the architect turn never
 * disposes; a green goal-head run, a landed owner or a PM hold close is its
 * exit. The top architect reads the goal pack; an epic's subarchitect reads
 * that epic's pack. A later raise with new evidence reopens through the
 * shared addressed snapshot in `addRaiseFact`; a record with no carried set
 * uses the pack-input moment (packprep start when it ran, else architect
 * start) and shows only facts that ended before it, so a fact with no endedAt
 * is not shown.
 */

import type { State } from "./concern-disposition-types.js";
import { dispositionLeavesOpen, markAddressed } from "./concern-state.js";
import type { StepRecord } from "./types.js";
import type { ConcernAudience } from "./context-pack/types.js";
import { visibleToPackAudience } from "./context-pack/debt.js";

function architectAudience(rec: StepRecord): ConcernAudience | undefined {
  if (rec.step === "architect") return { kind: "goal" };
  if (rec.step === "subarchitect" && rec.architect)
    return { kind: "epic", epic: rec.architect };
  return undefined;
}

/**
 * The newest architect-turn seq that showed each concern id to the audience's
 * pack (every turn when no audience is given): the ids a completed turn's pack
 * recorded carrying. A record with no outcome or no carried set showed nothing
 * an architect read.
 */
export function lastShownSeqs(
  records: readonly StepRecord[],
  audience: ConcernAudience | undefined,
): Map<string, number> {
  const shown = new Map<string, number>();
  for (const rec of records) {
    if (!rec.outcome || rec.shownConcerns === undefined) continue;
    const turn = architectAudience(rec);
    if (turn === undefined) continue;
    if (audience !== undefined && !sameAudience(audience, turn)) continue;
    for (const id of rec.shownConcerns)
      shown.set(id, Math.max(shown.get(id) ?? rec.seq, rec.seq));
  }
  return shown;
}

function sameAudience(a: ConcernAudience, b: ConcernAudience): boolean {
  if (a.kind === "goal") return b.kind === "goal";
  return b.kind === "epic" && b.epic === a.epic;
}

function boundaryMoment(
  records: readonly StepRecord[],
  rec: StepRecord,
): string {
  let moment = rec.startedAt;
  for (const record of records) {
    if (record.step !== "packprep") continue;
    if (record.iteration !== rec.iteration) continue;
    if (record.seq >= rec.seq) continue;
    moment = record.startedAt;
  }
  return moment;
}

/**
 * An architect turn addresses the architect-calibrated concerns its pack
 * showed: the ids its pack recorded carrying. The snapshot is what the pack
 * rendered, so a raise that landed after the pack was written is not shown.
 * Debt keeps its register, a failing-check concern waits for its recorded
 * exits (a green goal-head run, a landed owner or a PM hold close), and
 * owner-calibrated concerns stay until an owner steer or hold close, so none
 * is disposed here; a concern an earlier recorded fact already closed keeps
 * that disposition, while a later raise with new evidence reopens any addressed
 * concern.
 */
export function applyArchitectTurn(
  states: Map<string, State>,
  rec: StepRecord,
  records: readonly StepRecord[],
  bySlug: Parameters<typeof visibleToPackAudience>[1],
): void {
  const audience = architectAudience(rec);
  if (!audience) return;
  const shown = rec.shownConcerns;
  const carried = shown === undefined ? undefined : new Set(shown);
  const moment =
    shown === undefined ? boundaryMoment(records, rec) : rec.startedAt;
  for (const state of states.values()) {
    if (!dispositionLeavesOpen(state.disposition)) continue;
    if (state.derived.kind === "debt") continue;
    if (state.derived.gate !== undefined) continue;
    if (state.derived.calibration !== "architect") continue;
    const addressed =
      carried !== undefined
        ? carried.has(state.derived.id)
        : state.facts.some(
            (fact) =>
              fact.seq < rec.seq &&
              fact.record.endedAt !== undefined &&
              fact.record.endedAt < moment &&
              visibleToPackAudience(fact.record, bySlug, audience),
          );
    if (!addressed) continue;
    markAddressed(state, rec.seq);
  }
}
