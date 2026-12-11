/**
 * The architect turn's disposition: a concern its pack showed exits at that
 * turn, except a failing-check concern, which the architect turn never
 * disposes; a green goal-head run, a landed owner or a PM hold close is its
 * exit. The top architect reads the goal pack; an epic's subarchitect reads
 * that epic's pack. A later raise with new evidence reopens the concern
 * through the shared addressed snapshot in `addRaiseFact`.
 */

import type { State } from "./concern-disposition-types.js";
import { dispositionLeavesOpen, markAddressed } from "./concern-state.js";
import { visibleToPackAudience } from "./context-pack/debt.js";
import type { ConcernAudience } from "./context-pack/types.js";
import type { StepRecord } from "./types.js";

function architectAudience(rec: StepRecord): ConcernAudience | undefined {
  if (rec.step === "architect") return { kind: "goal" };
  if (rec.step === "subarchitect" && rec.architect)
    return { kind: "epic", epic: rec.architect };
  return undefined;
}

/**
 * An architect turn addresses the architect-calibrated concerns its pack
 * showed: raised before it and visible to its audience. Debt keeps its
 * register, a failing-check concern waits for its recorded exits (a green
 * goal-head run, a landed owner or a PM hold close), and owner-calibrated
 * concerns stay until an owner steer or hold close, so none is disposed here;
 * a concern an earlier recorded fact already closed keeps that disposition,
 * while a later raise with new evidence reopens any addressed concern.
 */
export function applyArchitectTurn(
  states: Map<string, State>,
  rec: StepRecord,
  bySlug: ReadonlyMap<string, string>,
): void {
  const audience = architectAudience(rec);
  if (!audience) return;
  for (const state of states.values()) {
    if (!dispositionLeavesOpen(state.disposition)) continue;
    if (state.derived.kind === "debt") continue;
    if (state.derived.gate !== undefined) continue;
    if (state.derived.calibration !== "architect") continue;
    const shown = state.facts.some(
      (fact) =>
        fact.seq < rec.seq &&
        visibleToPackAudience(fact.record, bySlug, audience),
    );
    if (shown) markAddressed(state, rec.seq);
  }
}
