/** Pure record ordering and wall-time helpers shared by reducers, metrics and context packs. */

import type { StepRecord } from "./types.js";

/** Record order: sequence, then start time when steps share a sequence. */
export function bySeq(a: StepRecord, b: StepRecord): number {
  return a.seq - b.seq || a.startedAt.localeCompare(b.startedAt);
}

/** Wall time a record measured, or the span between its start and end stamps. */
export function wallMsOf(rec: StepRecord): number {
  if (rec.wallMs !== undefined) return Math.max(0, rec.wallMs);
  if (!rec.endedAt) return 0;
  const start = Date.parse(rec.startedAt);
  const end = Date.parse(rec.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}
