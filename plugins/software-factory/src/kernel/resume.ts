import { isRecoverySealedCrash } from "./cause.js";
import {
  isCompletedPlanCheck,
  isFollowUpReviewCheck,
} from "./plan-check-outcome.js";
import { PLAN_CHECK_STEP } from "./steps.js";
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
 * The boundary is the next step, so a relaunch runs it before dispatch. A
 * plan-check turn that delivered no verdict (outage, missing or unreadable
 * report, or a crash launch recovery sealed) is `not run` and does not summon
 * the architect. Background `follow-up-review` turns are excluded so they
 * cannot displace boundary/wave-end plan-check evidence.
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
        !isFollowUpReviewCheck(record) &&
        !isRecoverySealedCrash(record),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return (
    latest !== undefined &&
    isCompletedPlanCheck(latest) &&
    latest.outcome!.planCheck!.verdict === "architect"
  );
}
