/**
 * Read-only accessor for retired `epic-drains` step records from earlier
 * goals: the kernel no longer writes them, but historical rosters stay
 * readable for the next boundary pack on upgrade.
 */
import type { DrainedEpic } from "./dispatch-types.js";
import type { StepRecord } from "./types.js";

const EPIC_DRAINS_STEP = "epic-drains";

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
