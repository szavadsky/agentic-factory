/** The outside-changes pack section: deduplicated containment incidents. */

import type { PromptLibrary } from "../prompts.js";
import { recordDirName } from "../store.js";
import type { StepRecord } from "../types.js";
import { sectionHeading } from "./append.js";
import type { ContextPackInput, OutsideChange } from "./types.js";

/**
 * Deduplicated `outside-change` incidents: one entry per distinct whole
 * `cause.detail` text, with the record ids that observed it. Verbatim grouping,
 * no prose parsing: one stable string per changed surface.
 */
export function outsideChanges(
  records: readonly StepRecord[],
): OutsideChange[] {
  const byDetail = new Map<string, OutsideChange>();
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  for (const record of sorted) {
    if (record.step !== "containment") continue;
    if (record.cause?.kind !== "outside-change") continue;
    const detail = record.cause.detail;
    const id = recordDirName(record.seq, record);
    const existing = byDetail.get(detail);
    if (existing) {
      existing.records.push(id);
    } else {
      byDetail.set(detail, { detail, records: [id] });
    }
  }
  return [...byDetail.values()].sort((a, b) =>
    a.detail.localeCompare(b.detail),
  );
}

/** The deduplicated incidents; absent when no incident was recorded. */
export function appendOutsideChanges(
  lines: string[],
  input: ContextPackInput,
  prompts: PromptLibrary,
): void {
  const entries = [...(input.outsideChanges ?? [])].sort((a, b) =>
    a.detail.localeCompare(b.detail),
  );
  if (entries.length === 0) return;
  lines.push("", sectionHeading("outsideChanges", prompts));
  for (const entry of entries) {
    const ids = [...entry.records].sort().join(", ");
    lines.push(`- ${entry.detail} (records: ${ids})`);
  }
}
