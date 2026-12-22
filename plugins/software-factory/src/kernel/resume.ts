import { isRecoverySealedCrash } from "./cause.js";
import { PLAN_CHECK_STEP } from "./plan-check.js";
import type { StepRecord } from "./types.js";

/** Script records whose finding leaves the resumed iteration's state unreachable to the script. */
export const UNREADABLE_STEPS: ReadonlySet<string> = new Set([
  "task-quarantine",
  "hold-quarantine",
]);

/**
 * Whether the resumed iteration holds an unreadable artifact: its scan
 * quarantined a task file or a hold file, so the work or the decision that
 * file carried is unreachable and only an agent can repair it. A clean resume
 * has none and needs no turn.
 */
export function hasUnreadableArtifact(
  records: readonly StepRecord[],
  iteration: number,
): boolean {
  return records.some(
    (record) =>
      record.iteration === iteration && UNREADABLE_STEPS.has(record.step),
  );
}

/**
 * Whether the resumed iteration's latest plan check summoned the architect.
 * The boundary is the next step, so a relaunch runs it before dispatch; a
 * plan-check turn that reports no verdict counts as architect, as dispatch
 * reads it. A crash launch recovery sealed never ran a checker turn, so it is
 * not a verdict and does not summon the architect.
 */
export function planCheckSummonsArchitect(
  records: readonly StepRecord[],
  iteration: number,
): boolean {
  const latest = records
    .filter(
      (record) =>
        record.iteration === iteration &&
        record.step === PLAN_CHECK_STEP &&
        record.actor === "agent" &&
        !isRecoverySealedCrash(record),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return (
    latest !== undefined &&
    (latest.outcome?.planCheck?.verdict ?? "architect") === "architect"
  );
}
