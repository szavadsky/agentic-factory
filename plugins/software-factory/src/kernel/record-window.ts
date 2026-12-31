/**
 * Shared record-window scanning: the bound filter, the concern walk and the
 * per-slug first touch. Status (the dashboard's feed) and `factory since`
 * read one implementation, so the page and the operator script never disagree
 * about what a record says.
 */

import { bySeq } from "./record-time.js";
import type { RecordConcern, SinceBound } from "./record-window-types.js";
import type { StepRecord } from "./types.js";

const SEQ_BOUND = /^\d+$/;

/**
 * Parses `--since`: an all-digit record seq (`02750`) or an ISO timestamp.
 * A bare year reads as a seq, never as a date.
 */
export function parseSinceBound(raw: string): SinceBound {
  const trimmed = raw.trim();
  if (SEQ_BOUND.test(trimmed)) return { kind: "seq", seq: Number(trimmed) };
  const at = Date.parse(trimmed);
  if (Number.isNaN(at))
    throw new Error(`--since "${raw}" is neither a record seq nor a timestamp`);
  return { kind: "time", at };
}

/** Whether the record sits inside the window: on or after the bound. */
export function inWindow(record: StepRecord, bound: SinceBound): boolean {
  if (bound.kind === "seq") return record.seq >= bound.seq;
  return Date.parse(record.startedAt) >= bound.at;
}

/** The window's records in append order. */
export function windowRecords(
  records: readonly StepRecord[],
  bound: SinceBound,
): StepRecord[] {
  return [...records].sort(bySeq).filter((record) => inWindow(record, bound));
}

/**
 * Every concern the records delivered, in the records' order, without review
 * dismissal marks. Positions index the record's own outcome concerns.
 */
export function deliveredConcerns(
  records: readonly StepRecord[],
): RecordConcern[] {
  return records.flatMap((record) =>
    (record.outcome?.concerns ?? []).flatMap((concern, index) =>
      concern.dismiss === "immaterial" ? [] : [{ record, concern, index }],
    ),
  );
}

/** Each slug's earliest record by seq. */
export function firstBySlug(
  records: readonly StepRecord[],
): Map<string, StepRecord> {
  const first = new Map<string, StepRecord>();
  for (const record of [...records].sort(bySeq)) {
    if (record.slug !== undefined && !first.has(record.slug))
      first.set(record.slug, record);
  }
  return first;
}
