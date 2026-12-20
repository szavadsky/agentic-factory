/** Non-quota tier failure latch: cooldown, one due probe, and probe settling. */

import type { Harness, ModelRef, Stop } from "../harness/types.js";
import type { PoolReset } from "./quota-pools-types.js";
import type {
  TierCall,
  TierLatchState,
  TierLeg,
  TierProbeOutcome,
} from "./tier-latch-types.js";
import type { KernelRuntime } from "./types.js";

/** Unique key for one tier leg (harness, model, effort), used for dedup and launch latching. */
export function tierKey(tier: {
  harness: Harness | string;
  model: ModelRef | string;
  effort?: string;
}): string {
  const harnessId =
    typeof tier.harness === "string" ? tier.harness : tier.harness.id;
  const modelId = typeof tier.model === "string" ? tier.model : tier.model.id;
  return `${harnessId}\u0000${modelId}\u0000${tier.effort ?? ""}`;
}

/** How long a non-quota tier failure stays cooling before one probe may test the leg again. */
export const TIER_RECOVERY_COOLDOWN_MS = 5 * 60_000;

function tierNow(runtime: KernelRuntime, now?: number): number {
  return now ?? runtime.now?.() ?? Date.now();
}

/** The latch state of one tier leg: free when unlatched, due when its cooldown passed. */
export function tierLatchState(
  runtime: KernelRuntime,
  tier: TierLeg,
  now?: number,
): TierLatchState {
  const stored = runtime.failedTiers?.get(tierKey(tier));
  if (stored === undefined) return "free";
  if (stored.probing === true) return "probing";
  return stored.resetAt > tierNow(runtime, now) ? "cooling" : "due";
}

/**
 * Whether a non-quota failure already latched this tier leg for the current
 * launch: it is cooling, or probing (a probe is due or in flight).
 */
export function tierFailed(
  runtime: KernelRuntime,
  tier: TierLeg,
  now?: number,
): boolean {
  const state = tierLatchState(runtime, tier, now);
  return state === "cooling" || state === "probing";
}

/** Latches one failed tier leg in memory for the current launch only; a cooling latch is never shortened. */
export function latchFailedTier(
  runtime: KernelRuntime,
  tier: TierLeg,
  now?: number,
): void {
  if (!runtime.failedTiers) runtime.failedTiers = new Map();
  const key = tierKey(tier);
  const stored = runtime.failedTiers.get(key);
  const resetAt = tierNow(runtime, now) + TIER_RECOVERY_COOLDOWN_MS;
  runtime.failedTiers.set(key, {
    resetAt:
      stored === undefined || stored.probing === true
        ? resetAt
        : Math.max(stored.resetAt, resetAt),
  });
}

/**
 * Decides one tier call for the leg: a cooling or probing latch refuses it,
 * and a due latch yields exactly one probe. The claim lands synchronously
 * before the call, so concurrent legs read the latch as probing.
 */
export function takeTierCall(
  runtime: KernelRuntime,
  tier: TierLeg,
  now?: number,
): TierCall {
  const pools = runtime.failedTiers;
  if (pools === undefined) return { kind: "free" };
  const key = tierKey(tier);
  const stored = pools.get(key);
  if (stored === undefined) return { kind: "free" };
  if (stored.probing === true || stored.resetAt > tierNow(runtime, now))
    return { kind: "latched" };
  const claim: PoolReset = { resetAt: stored.resetAt, probing: true };
  pools.set(key, claim);
  return { kind: "probe", claim };
}

/**
 * Settles a probe claim: served clears the latch for every alias sharing the
 * leg, failed re-cools it, inconclusive leaves it due. Another latch stored
 * while the probe ran is never dropped.
 */
export function settleTierProbe(
  runtime: KernelRuntime,
  tier: TierLeg,
  claim: PoolReset,
  outcome: TierProbeOutcome,
  now?: number,
): boolean {
  const pools = runtime.failedTiers;
  const key = tierKey(tier);
  if (pools === undefined || pools.get(key) !== claim) return false;
  if (outcome === "served") pools.delete(key);
  else if (outcome === "failed")
    pools.set(key, {
      resetAt: tierNow(runtime, now) + TIER_RECOVERY_COOLDOWN_MS,
    });
  else pools.set(key, { resetAt: claim.resetAt });
  return true;
}

/** How a probe's stop settles it: a quota answer proves the leg answered; cancelled/unavailable prove nothing. */
export function tierProbeOutcome(stop: Stop): TierProbeOutcome {
  if (stop.kind === "infra") {
    if (stop.cause === "quota") return "served";
    if (stop.cause === "unavailable") return "inconclusive";
    return "failed";
  }
  return stop.kind === "cancelled" ? "inconclusive" : "served";
}
