/**
 * Shared helpers for the three task-flow endings (`integrate`, `no-commit`,
 * `do-not-integrate`) and legacy `status` records. One source of truth for
 * reducer, flow settlement, expectations, metrics, and concern creation.
 */

import { makeCause } from "./cause.js";
import type { Cause, Concern, Ending, Outcome } from "./types.js";

/** Whether an outcome carries either a task `ending` or a non-task `status`. */
export function hasOutcomeDecision(
  outcome: Pick<Outcome, "ending" | "status"> | undefined,
): boolean {
  return outcome?.ending !== undefined || outcome?.status !== undefined;
}

/**
 * Whether the outcome completed work normally: `ending: "integrate"` for task
 * steps, or `status: "done"` for non-task / legacy steps.
 */
export function isIntegrateOutcome(
  outcome: Pick<Outcome, "ending" | "status"> | undefined,
): boolean {
  if (!outcome) return false;
  if (outcome.ending !== undefined)
    return outcome.ending.ending === "integrate";
  return outcome.status === "done";
}

/**
 * Whether the outcome indicates a completed turn that owes role fields
 * (`verdict`, `qa`, `changeSummary`): `integrate` for task steps, or anything
 * other than `blocked`/`failed` for non-task / legacy steps.
 */
export function isCompletedOutcome(
  outcome: Pick<Outcome, "ending" | "status"> | undefined,
): boolean {
  if (!outcome) return false;
  if (outcome.ending !== undefined)
    return outcome.ending.ending === "integrate";
  return outcome.status !== "failed" && outcome.status !== "blocked";
}

/**
 * Whether the outcome explicitly ended with an `already-done` no-commit
 * ending: closes the task as finished immediately, raises no concern, and
 * starts dependents.
 */
export function isAlreadyDoneEnding(
  ending: Ending | undefined,
): ending is Extract<Ending, { ending: "no-commit"; why: "already-done" }> {
  return ending?.ending === "no-commit" && ending.why === "already-done";
}

/**
 * Whether the outcome explicitly stopped the task with a concern-raising
 * ending (`no-commit` with `blocked`/`moot`, or `do-not-integrate`).
 */
export function isHeldEnding(
  ending: Ending | undefined,
): ending is
  | Extract<Ending, { ending: "no-commit"; why: "blocked" | "moot" }>
  | Extract<Ending, { ending: "do-not-integrate" }> {
  if (!ending) return false;
  if (ending.ending === "do-not-integrate") return true;
  return (
    ending.ending === "no-commit" &&
    (ending.why === "blocked" || ending.why === "moot")
  );
}

/**
 * Whether the outcome represents a failure/stop ending for waste and launch
 * accounting: `no-commit` (`blocked`/`moot`), `do-not-integrate`, or legacy
 * `blocked`/`failed` status.
 */
export function isFailedOrBlockedOutcome(
  outcome: Pick<Outcome, "ending" | "status"> | undefined,
): boolean {
  if (!outcome) return false;
  if (outcome.ending !== undefined) return isHeldEnding(outcome.ending);
  return outcome.status === "blocked" || outcome.status === "failed";
}

/** The upscope remainder text on an `integrate` ending, if present. */
export function endingUpscopeText(
  outcome: Pick<Outcome, "ending"> | undefined,
): string | undefined {
  if (outcome?.ending?.ending !== "integrate") return undefined;
  return outcome.ending.upscope;
}

/** Display label for an outcome in park evidence, logs, and progress lines. */
export function outcomeLabel(
  outcome: Pick<Outcome, "verdict" | "ending" | "status"> | undefined,
): string | undefined {
  if (!outcome) return undefined;
  if (outcome.verdict !== undefined) return outcome.verdict;
  if (outcome.ending !== undefined) {
    return outcome.ending.ending === "no-commit"
      ? outcome.ending.why
      : outcome.ending.ending;
  }
  return outcome.status;
}

/** The typed cause for a stopping task ending. */
export function endingCause(
  ending:
    | Extract<Ending, { ending: "no-commit" }>
    | Extract<Ending, { ending: "do-not-integrate" }>,
): Cause {
  if (ending.ending === "no-commit") {
    return makeCause(ending.why, ending.note);
  }
  return makeCause(
    "do-not-integrate",
    `${ending.wrong}; would help: ${ending.wouldHelp}`,
  );
}

/**
 * The concern raised by a stopping task ending (`blocked`, `moot`, or
 * `do-not-integrate`). `integrate` and `already-done` raise no concern.
 */
export function endingConcern(
  slug: string,
  ending: Ending,
  evidence?: string,
): Concern | undefined {
  if (ending.ending === "integrate") return undefined;
  if (ending.ending === "no-commit") {
    if (ending.why === "already-done") return undefined;
    return {
      kind: "plan",
      text: `${slug} ${ending.why}: ${ending.note}`,
      ...(evidence ? { evidence } : {}),
    };
  }
  return {
    kind: "risk",
    text: `${slug} do not integrate: ${ending.wrong}; would help: ${ending.wouldHelp}`,
    ...(evidence ? { evidence } : {}),
  };
}
