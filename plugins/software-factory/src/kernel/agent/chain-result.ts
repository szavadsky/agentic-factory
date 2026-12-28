/** The chain's accumulated result: attempts, usage, served splits and the no-live-tier cause. */

import type { SessionRef, TurnResult } from "../../harness/types.js";
import { addUsage, reportsUsage, zeroUsage } from "../../harness/usage.js";
import { isFaultDown, probeFaultTarget } from "../fault-policy.js";
import { noLiveTierCause, tierFailed } from "../flow-context.js";
import { hasStopFile } from "../launch-bounds.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "../owner-only-faults.js";
import { tierKey } from "../tier-latch.js";
import type { KernelRuntime } from "../types.js";
import type { AgentTurnSpec, ChainResult, ChainState, Tier } from "./types.js";

export function absorbChainCall(
  state: ChainState,
  result: TurnResult,
  harnessId: string,
): void {
  for (const attempt of result.attempts ?? []) {
    state.attempts.push({ ...attempt, harness: harnessId });
  }
  state.usage = state.usage
    ? addUsage(state.usage, result.usage)
    : result.usage;
  if (result.served && (result.attempts?.length ?? 0) <= 1) {
    state.served.push(...result.served);
  } else if (result.served || reportsUsage(result.usage)) {
    // A split covers one call's usage; with retried calls in the same harness
    // turn their usage is outside it, so the aggregate stays. A call that
    // measured tokens without a split makes the launch unsplittable.
    state.servedOpen = false;
  }
}

/**
 * The turn no longer has a live tier: every pool latched after the target was
 * resolved. No harness call may run; the record carries the same cause the
 * resolver would have named.
 */
function noLiveTierResult(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): TurnResult {
  return {
    stop: {
      kind: "infra",
      cause: "unavailable",
      details: noLiveTierCause(runtime, spec.target.alias, spec.target.tiers),
    },
    text: "",
    usage: zeroUsage(),
    model: spec.target.model,
    attempts: [],
  };
}

function ownerOnlyTurnResult(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): TurnResult | undefined {
  const fault = ownerOnlyFault(runtime);
  if (fault === undefined) return undefined;
  return {
    stop: { kind: "infra", ...ownerOnlyFaultStop(fault) },
    text: "",
    usage: zeroUsage(),
    model: spec.target.model,
    attempts: [],
  };
}

/** A turn ended by STOP or abort before any tier call ran. */
export function cancelledTurnResult(spec: AgentTurnSpec): TurnResult {
  return {
    stop: { kind: "cancelled" },
    text: "",
    usage: zeroUsage(),
    model: spec.target.model,
    attempts: [],
  };
}

/** The chain's result, with the no-live-tier cause when no tier ran. */
export function chainOutcome(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  state: ChainState,
  index: number,
  result: TurnResult | undefined,
): ChainResult {
  if (result === undefined) {
    result = hasStopFile(runtime)
      ? cancelledTurnResult(spec)
      : (ownerOnlyTurnResult(runtime, spec) ?? noLiveTierResult(runtime, spec));
    absorbChainCall(state, result, spec.target.harness.id);
  }
  if (state.usage === undefined) {
    absorbChainCall(state, result, spec.target.harness.id);
  }
  return {
    result,
    endIndex: index,
    attempts: state.attempts,
    usage: state.usage!,
    ...(state.servedOpen && state.served.length > 0
      ? { served: state.served }
      : {}),
    ...(state.firstDispatch ? { firstDispatch: state.firstDispatch } : {}),
  };
}

/**
 * What a leg another turn latched means here: skip it, park on the refusal, or call it.
 * A due latch reads live here and legGate claims its probe; cooling/probing
 * latches keep the existing skip/park/call behavior.
 */
export function latchedLegAction(
  runtime: KernelRuntime,
  tiers: readonly Tier[],
  index: number,
  current: SessionRef | undefined,
  previousRefused: boolean,
): "skip" | "park" | "call" {
  const tier = tiers[index]!;
  if (
    isFaultDown(runtime, "turn", tierKey(tier)) ||
    isFaultDown(runtime, "probe", probeFaultTarget(tier.harness, tier.model))
  ) {
    return index + 1 < tiers.length ? "skip" : "park";
  }
  const keepsSession =
    current !== undefined && current.harness === tier.harness.id;
  if (keepsSession || !tierFailed(runtime, tier)) return "call";
  if (index + 1 < tiers.length) return "skip";
  // A leg's refusal parks rather than falling onto a dead last leg, even when
  // its fresh retry then ended infra.
  return previousRefused ? "park" : "call";
}
