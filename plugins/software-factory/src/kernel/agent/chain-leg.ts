/** Fallback leg selection: gate decisions, semaphore slots and post-wait revalidation. */

import type { SessionRef } from "../../harness/types.js";
import { AcquireAborted } from "../../core/semaphores.js";
import {
  settleTierProbe,
  takeTierCall,
  tierLatchState,
  tierPoolKey,
} from "../flow-context.js";
import type { TierSlotUse } from "../flow-types.js";
import { hasStopFile } from "../launch-bounds.js";
import { hasOwnerOnlyFault } from "../owner-only-faults.js";
import {
  type PoolReset,
  poolExhausted,
  settlePoolProbe,
  settleStoredPoolProbe,
  takePoolCall,
} from "../quota-pools.js";
import type { KernelRuntime } from "../types.js";
import { tierKey } from "../tier-latch.js";
import { latchedLegAction } from "./chain-result.js";
import type {
  AgentTurnSpec,
  LegGate,
  PickedLeg,
  RunLegGate,
  Tier,
} from "./types.js";

/** Decides whether a leg runs, is skipped, or ends the chain. */
function legGate(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  index: number,
  current: SessionRef | undefined,
  previousRefused: boolean,
): LegGate {
  const latched = latchedLegAction(
    runtime,
    spec.target.tiers,
    index,
    current,
    previousRefused,
  );
  if (latched === "park") return { kind: "stop" };
  if (latched === "skip") return { kind: "skip" };
  const isLast = index + 1 >= spec.target.tiers.length;
  const keepsSession =
    current !== undefined && current.harness === tier.harness.id;
  const state = tierLatchState(runtime, tier);
  // Another turn's probe owns this leg; a session that keeps it still runs.
  if (state === "probing" && !keepsSession)
    return isLast ? { kind: "stop" } : { kind: "skip" };
  // The quota pool decides before any tier claim, so a pool skip strands none.
  const call = takePoolCall(runtime.exhaustedPools, tierPoolKey(tier));
  if (call.kind === "latched")
    return isLast ? { kind: "stop" } : { kind: "skip" };
  let tierProbe: PoolReset | undefined;
  if (state === "due") {
    const tierCall = takeTierCall(runtime, tier);
    if (tierCall.kind !== "probe") {
      // Unreachable synchronously (due cannot change inside this gate); never strand the pool claim.
      if (call.kind === "probe")
        settlePoolProbe(
          runtime.exhaustedPools,
          tierPoolKey(tier),
          call.claim,
          false,
          runtime.configs.run,
        );
      return isLast ? { kind: "stop" } : { kind: "skip" };
    }
    tierProbe = tierCall.claim;
  }
  return {
    kind: "run",
    call,
    ...(tierProbe === undefined ? {} : { tierProbe }),
  };
}

/** Releases both probe claims when a leg does not run. */
export async function releaseAbandonedProbes(
  runtime: KernelRuntime,
  tier: Tier,
  gate: RunLegGate,
): Promise<void> {
  if (gate.tierProbe !== undefined)
    settleTierProbe(runtime, tier, gate.tierProbe, "inconclusive");
  if (gate.call.kind === "probe")
    await settleStoredPoolProbe({
      paths: runtime.paths,
      pools: runtime.exhaustedPools,
      pool: tierPoolKey(tier),
      claim: gate.call.claim,
      served: false,
      run: runtime.configs.run,
    });
}

/**
 * Revalidates a gate after its semaphore slot was obtained: another leg may
 * have latched the pool or tier while this one waited.
 */
export function gateStillLive(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  index: number,
  current: SessionRef | undefined,
  previousRefused: boolean,
  gate: RunLegGate,
): boolean {
  const pool = tierPoolKey(tier);
  if (gate.call.kind === "probe") {
    if (runtime.exhaustedPools.get(pool) !== gate.call.claim) return false;
  } else if (poolExhausted(runtime.exhaustedPools, pool)) {
    return false;
  }
  if (gate.tierProbe !== undefined) {
    if (runtime.failedTiers?.get(tierKey(tier)) !== gate.tierProbe)
      return false;
  } else {
    if (
      latchedLegAction(
        runtime,
        spec.target.tiers,
        index,
        current,
        previousRefused,
      ) !== "call"
    )
      return false;
    const keepsSession =
      current !== undefined && current.harness === tier.harness.id;
    if (tierLatchState(runtime, tier) === "probing" && !keepsSession)
      return false;
  }
  return true;
}

type BusyLeg = { index: number; tier: Tier; gate: RunLegGate };

type ScanResult = PickedLeg | { kind: "busy"; busy: BusyLeg };

/** One ordered pass over the remaining legs, trying each runnable tier's slot. */
async function scanLegs(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  slots: TierSlotUse,
  start: number,
  entryIndex: number,
  entrySession: SessionRef | undefined,
  current: SessionRef | undefined,
  previousRefused: boolean,
): Promise<ScanResult> {
  const tiers = spec.target.tiers;
  let busy: BusyLeg | undefined;
  for (let index = start; index < tiers.length; index += 1) {
    const tier = tiers[index]!;
    const gate = legGate(runtime, spec, tier, index, current, previousRefused);
    if (gate.kind === "skip") continue;
    if (gate.kind === "stop") {
      if (busy === undefined) return { kind: "stop", index };
      break;
    }
    if (slots.tryUseTier(tier)) {
      if (busy !== undefined)
        await releaseAbandonedProbes(runtime, busy.tier, busy.gate);
      return { kind: "run", index, tier, gate };
    }
    if (
      index === entryIndex &&
      entrySession !== undefined &&
      entrySession.harness === tier.harness.id
    ) {
      busy = { index, tier, gate };
      break;
    }
    if (busy === undefined) busy = { index, tier, gate };
    else await releaseAbandonedProbes(runtime, tier, gate);
  }
  return busy === undefined
    ? { kind: "stop", index: tiers.length }
    : { kind: "busy", busy };
}

function waitSignalOf(spec: AgentTurnSpec): AbortSignal | undefined {
  return spec.waitSignal ?? spec.signal;
}

/** Signals an in-progress chain must stop before starting its next call. */
export function chainStop(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): "stop" | "abort" | undefined {
  if (waitSignalOf(spec)?.aborted) return "abort";
  if (hasStopFile(runtime) || hasOwnerOnlyFault(runtime)) return "stop";
  return undefined;
}

/**
 * Picks the next runnable leg in chain order: tried tiers whose semaphore set
 * is busy are skipped for later live legs; waiting is limited to the entry leg
 * whose session it owns, and only when no later leg fits does it wait on that
 * leg's slot. After waiting it rechecks STOP, pool and tier latches so a
 * stale decision never starts a call.
 */
export async function pickLeg(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  slots: TierSlotUse,
  fromIndex: number,
  entryIndex: number,
  entrySession: SessionRef | undefined,
  current: SessionRef | undefined,
  previousRefused: boolean,
): Promise<PickedLeg> {
  let start = fromIndex;
  for (;;) {
    if (start >= spec.target.tiers.length)
      return { kind: "stop", index: start };
    if (waitSignalOf(spec)?.aborted) return { kind: "aborted", index: start };
    const scan = await scanLegs(
      runtime,
      spec,
      slots,
      start,
      entryIndex,
      entrySession,
      current,
      previousRefused,
    );
    if (scan.kind !== "busy") return scan;
    const { busy } = scan;
    try {
      await slots.useTier(busy.tier, waitSignalOf(spec));
    } catch (err) {
      if (!(err instanceof AcquireAborted)) throw err;
      await releaseAbandonedProbes(runtime, busy.tier, busy.gate);
      slots.releaseAfterCall?.();
      return { kind: "aborted", index: busy.index };
    }
    if (waitSignalOf(spec)?.aborted) {
      await releaseAbandonedProbes(runtime, busy.tier, busy.gate);
      slots.releaseAfterCall?.();
      return { kind: "aborted", index: busy.index };
    }
    if (hasStopFile(runtime)) {
      await releaseAbandonedProbes(runtime, busy.tier, busy.gate);
      slots.releaseAfterCall?.();
      return { kind: "stop", index: busy.index };
    }
    if (
      gateStillLive(
        runtime,
        spec,
        busy.tier,
        busy.index,
        current,
        previousRefused,
        busy.gate,
      )
    )
      return { kind: "run", ...busy };
    await releaseAbandonedProbes(runtime, busy.tier, busy.gate);
    slots.releaseAfterCall?.();
    start = busy.index + 1;
  }
}
