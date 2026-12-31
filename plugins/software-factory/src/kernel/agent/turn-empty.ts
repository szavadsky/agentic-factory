/** Empty-turn detection, retry/failover and empty-delivery leg accounting. */

import type { Stop, TurnAttempt } from "../../harness/types.js";
import { reportsUsage } from "../../harness/usage.js";
import {
  markEmptyDeliveryAttempts,
  markEmptyDeliveryLegDown,
  recordEmptyDelivery,
} from "../fault-policy.js";
import { hasStopFile } from "../launch-bounds.js";
import { isHalted } from "./chain.js";
import { worktreeHasEdits } from "./chain-resume.js";
import type { AgentTurnState, ChainAsk, Tier } from "./types.js";

const EMPTY_TURN_DETAILS = "zero-usage, no-output";

const EMPTY_TURN_STOP: Stop = {
  kind: "infra",
  cause: "glitch",
  details: EMPTY_TURN_DETAILS,
};

/** True when the turn ended without an outcome (not malformed and not halted). */
export function missingOutcome(state: AgentTurnState): boolean {
  return (
    state.outcomeAbsent &&
    state.outcome === null &&
    state.findings.length > 0 &&
    !isHalted(state.stop) &&
    !hasStopFile(state.runtime)
  );
}

export function afterRepairMissingOutcome(state: AgentTurnState): boolean {
  return (
    missingOutcome(state) &&
    state.tierIndex + 1 < state.spec.target.tiers.length
  );
}

/**
 * Whether a completed turn did nothing observable: no reported usage on the
 * last leg call, no outcome (delivered or malformed), no reply text, and no
 * worktree edits.
 */
async function isEmptyTurn(state: AgentTurnState): Promise<boolean> {
  if (state.stop.kind !== "done") return false;
  if (!state.outcomeAbsent || state.outcome !== null) return false;
  if (state.text.trim() !== "") return false;
  if (reportsUsage(state.lastResult.usage)) return false;
  return !(await worktreeHasEdits(state.spec.cwd, state.spec.meta.base));
}

export function trailingTierAttemptIndex(
  attempts: readonly TurnAttempt[],
  tier: Tier,
): number {
  let fromIndex = attempts.length;
  while (fromIndex > 0) {
    const attempt = attempts[fromIndex - 1];
    if (
      !attempt ||
      attempt.model.id !== tier.model.id ||
      (attempt.harness !== undefined && attempt.harness !== tier.harness.id) ||
      (attempt.model.effort !== undefined &&
        attempt.model.effort !== tier.model.effort)
    ) {
      break;
    }
    fromIndex -= 1;
  }
  return fromIndex;
}

export function recordTierEmptyDelivery(
  state: AgentTurnState,
  tier: Tier,
  replaced: boolean,
): void {
  const count = recordEmptyDelivery(
    state.runtime,
    tier,
    state.spec.meta.slug ?? state.spec.meta.step,
  );
  markEmptyDeliveryLegDown(state.runtime, tier, count, replaced);
}

/**
 * Retries once de novo on a single/last leg or fails over to the next leg when
 * a completed turn had no usage and no output, spending no reminder.
 */
export async function settleEmptyTurn(
  state: AgentTurnState,
  ask: ChainAsk,
  attemptStart: number,
  runCall: (nextIndex: number, ask: ChainAsk) => Promise<void>,
): Promise<void> {
  let hopped = false;
  let callStart = attemptStart;
  while (!hasStopFile(state.runtime) && (await isEmptyTurn(state))) {
    const failedTier = state.spec.target.tiers[state.tierIndex];
    const hasNextLeg = state.tierIndex + 1 < state.spec.target.tiers.length;
    markEmptyDeliveryAttempts(state.attempts, callStart, EMPTY_TURN_DETAILS);
    if (!hasNextLeg && hopped) {
      if (failedTier) recordTierEmptyDelivery(state, failedTier, false);
      state.stop = EMPTY_TURN_STOP;
      return;
    }
    if (hasNextLeg && failedTier) {
      recordTierEmptyDelivery(state, failedTier, true);
    }
    hopped = true;
    const nextIndex = hasNextLeg ? state.tierIndex + 1 : state.tierIndex;
    callStart = state.attempts.length;
    await runCall(nextIndex, ask);
  }
}
