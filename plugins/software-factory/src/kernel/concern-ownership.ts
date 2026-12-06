/**
 * Concern ownership below the architect: a task file that cites a concern key
 * or a debt id in its frontmatter `concerns:` owns that item. An owned item
 * leaves the architect pack while its task is open. A merged owner keeps it
 * gone unless a later record, or the owner's own outcome, raises it again;
 * a cancelled owner never owned it.
 */

import type { ConcernOwner, ConcernRaise } from "./concern-ownership-types.js";
import type { StepRecord, TaskFile } from "./types.js";

/** When each task merged (or finished) and which tasks were cancelled. */
function taskEnds(records: readonly StepRecord[]): {
  ended: Map<string, number>;
  cancelled: Set<string>;
} {
  const ended = new Map<string, number>();
  const cancelled = new Set<string>();
  for (const rec of records) {
    if (!rec.slug) continue;
    if (rec.step === "cancel") cancelled.add(rec.slug);
    const landed = (rec.step === "merge" || rec.step === "finish") && rec.ok;
    if (landed)
      ended.set(rec.slug, Math.max(ended.get(rec.slug) ?? -1, rec.seq));
  }
  return { ended, cancelled };
}

/**
 * The cited keys that are owned right now, each with its owning task.
 * `raisesOf` lists every record that raised the item a key names.
 */
export function ownedKeys(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  raisesOf: (key: string) => readonly ConcernRaise[],
): Map<string, ConcernOwner> {
  const { ended, cancelled } = taskEnds(records);
  const owned = new Map<string, ConcernOwner>();
  for (const task of tasks) {
    if (cancelled.has(task.slug)) continue;
    const landedAt = ended.get(task.slug);
    for (const key of task.concerns ?? []) {
      if (landedAt !== undefined) {
        const residual = raisesOf(key).some(
          (raise) => raise.slug === task.slug || raise.seq > landedAt,
        );
        if (residual) continue;
      }
      const existing = owned.get(key);
      if (existing?.open) continue;
      owned.set(key, { slug: task.slug, open: landedAt === undefined });
    }
  }
  return owned;
}
