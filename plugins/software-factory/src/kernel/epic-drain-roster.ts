/**
 * The drained-epic roster as a step record: dispatch end writes what it left
 * drained, and the next launch's boundary pack reads it back when the in-memory
 * handoff is gone.
 */
import type { DrainedEpic } from "./dispatch-types.js";
import { scriptMeta } from "./record.js";
import type { ArtifactStore, StepRecord } from "./types.js";

const EPIC_DRAINS_STEP = "epic-drains";

/**
 * Writes the roster a dispatch ended with. An empty roster writes nothing
 * unless an earlier roster for the iteration still reads non-empty: then it
 * writes a superseder so the newest-wins read no longer sees the stale drains.
 */
export async function recordEpicDrains(
  store: ArtifactStore,
  iteration: number,
  drained: readonly DrainedEpic[],
): Promise<void> {
  if (
    drained.length === 0 &&
    recordedEpicDrains(await store.listRecords(), iteration).length === 0
  )
    return;
  await store.appendRecord(scriptMeta(iteration, EPIC_DRAINS_STEP), {
    ok: true,
    drainedEpics: [...drained],
  });
}

/** The newest roster an iteration's dispatch recorded; empty when none did. */
export function recordedEpicDrains(
  records: readonly StepRecord[],
  iteration: number,
): DrainedEpic[] {
  const last = records
    .filter(
      (record) =>
        record.iteration === iteration &&
        record.step === EPIC_DRAINS_STEP &&
        record.endedAt !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return last?.drainedEpics ?? [];
}
