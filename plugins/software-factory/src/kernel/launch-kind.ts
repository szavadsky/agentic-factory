/** Pure launch-kind classification shared by derive, review and metrics. */

import type { Stop, TurnAttempt, Usage } from "../harness/types.js";
import { isGlitchTurn } from "./glitch.js";
import { qaReportOf } from "./qa-report.js";
import { isFailedOrBlockedOutcome } from "./task-ending.js";
import type { LaunchKind, Outcome } from "./types.js";

export function sameModel(
  left: { id: string; effort?: string },
  right: { id: string; effort?: string },
): boolean {
  return left.id === right.id && (left.effort ?? "") === (right.effort ?? "");
}

/**
 * An infra stop followed by a different model or harness: the tier walk moved
 * on because retries could not cure the stop.
 */
export function hasFallbackHop(
  attempts: readonly TurnAttempt[] | undefined,
): boolean {
  if (!attempts) return false;
  for (let i = 1; i < attempts.length; i += 1) {
    const previous = attempts[i - 1]!;
    const next = attempts[i]!;
    if (previous.stop.kind !== "infra") continue;
    if (
      sameModel(previous.model, next.model) &&
      previous.harness === next.harness
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * The launch kind a turn's own facts give, none for a normal turn. A glitch is
 * `isGlitchTurn`'s answer, the same predicate the waste ledger asks; a fallback
 * hop is a glitch launch too, because the turn left the tier. A genuine infra
 * stop is never a glitch: it keeps its own classification and stores no glitch
 * kind. A turn that delivered after a reminder delivered: its repair finding
 * is recorded, so it is no failure. A reject spends a change request like
 * `changes`. A cancellation is the operator stopping
 * the turn, not the model failing.
 */
export function launchKindOf(rec: {
  stop?: Stop;
  outcome?: Outcome;
  attempts?: readonly TurnAttempt[];
  repairFindings?: readonly string[];
  usage?: Usage;
  edits?: { files?: number };
}): LaunchKind | undefined {
  if (isGlitchTurn(rec)) return "glitch";
  if (hasFallbackHop(rec.attempts)) return "glitch";
  if (rec.outcome?.verdict === "changes" || rec.outcome?.verdict === "reject")
    return "change-request";
  if (qaReportOf(rec.outcome ?? undefined)?.verdict === "changes")
    return "qa-finding";
  if (isFailedOrBlockedOutcome(rec.outcome)) {
    return "failure";
  }
  if (rec.stop?.kind === "cancelled") return undefined;
  if (rec.outcome === undefined && (rec.repairFindings?.length ?? 0) > 0) {
    return "failure";
  }
  return undefined;
}
