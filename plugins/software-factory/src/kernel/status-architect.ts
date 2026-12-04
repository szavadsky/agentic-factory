/** The dashboard's architect view: the latest top-level architect report. */

import type { StatusArchitect } from "./status-types.js";
import { recordPath } from "./store.js";
import type { StepRecord } from "./types.js";

/**
 * The latest architect turn's report: summary, goal decision, key decisions
 * and tradeoff highlights. Subarchitect reports stay in their epic summaries;
 * the goal dashboard shows the top architect only. Undefined before the first
 * architect turn.
 */
export function statusArchitect(
  records: readonly StepRecord[],
): StatusArchitect | undefined {
  const latest = records
    .filter((record) => record.step === "architect" && record.outcome)
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  const outcome = latest?.outcome;
  if (!latest || !outcome) return undefined;
  return {
    summary: outcome.summary,
    iteration: latest.iteration,
    ...(outcome.decision ? { decision: outcome.decision } : {}),
    record: recordPath(latest),
    decisions: (outcome.decisions ?? []).map((entry) => ({
      decision: entry.decision,
      options: [...entry.options],
      rationale: entry.rationale,
    })),
    tradeoffs: [...(outcome.tradeoffs ?? [])],
  };
}
