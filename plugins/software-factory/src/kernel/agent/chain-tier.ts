/** One tier call: its quota pool, semaphore, harness dispatch and probe/quota settling. */

import { runWithLeaseContext } from "../../core/lease-context.js";
import {
  LEASE_PRIORITY_ENV,
  resolveLeasePriority,
} from "../../core/lease-priority.js";
import {
  LeaseAbortedError,
  LeaseTierOrderError,
  LeaseWaitTimeoutError,
} from "../../core/lease-store.js";
import type { Lease } from "../../core/lease-store-types.js";
import { reapSeamStrays } from "../../core/seam-processes.js";
import type { PoolLatch, SessionRef, TurnResult } from "../../harness/types.js";
import { zeroUsage } from "../../harness/usage.js";
import { tierPoolKey } from "../flow-context.js";
import type { TierSlotUse } from "../flow-types.js";
import {
  latchQuotaStop,
  markPoolExhausted,
  type PoolCall,
  type PoolReset,
  poolExhausted,
  settleStoredPoolProbe,
} from "../quota-pools.js";
import { turnSemaphoreNames } from "../semaphores.js";
import { silenceProbeExchange } from "../silence-probe.js";
import {
  acquireTurnLease,
  endedByStop,
  tryAcquireTurnLease,
  turnLeaseNeeded,
} from "../turn-leases.js";
import type { TurnLeaseOptions } from "../turn-leases-types.js";
import type { Timeouts } from "../types/flow.js";
import type { KernelRuntime } from "../types.js";
import { turnWithTimeout } from "./turn-timeout.js";
import type { AgentTurnSpec, ChainInstruction, Tier } from "./types.js";

/**
 * The tier's quota pool, read before every retry, fallback and tier call.
 * `dead()` latches in memory at once; the store write follows in
 * `markTierQuota`, so another leg's reader sees the decision first.
 *
 * A probe reports its own claim live: it is the call that finds out whether
 * the pool recovered, so the harness may still sit out a stated quota wait or
 * a transient backoff inside it. Any other latch — another leg's, or the
 * probe's own `dead()` replacement — reads dead.
 */
function tierPool(
  runtime: KernelRuntime,
  tier: Tier,
  call: PoolCall,
): PoolLatch {
  const pool = tierPoolKey(tier);
  const claim = call.kind === "probe" ? call.claim : undefined;
  return {
    live: () =>
      claim === undefined
        ? !poolExhausted(runtime.exhaustedPools, pool)
        : runtime.exhaustedPools.get(pool) === claim,
    dead: (stop) => {
      latchQuotaStop(
        runtime.exhaustedPools,
        pool,
        runtime.configs.run,
        stop.kind === "infra" ? stop.details : undefined,
      );
    },
  };
}

/** One tier runs one harness call; the caller has already gated the session. */
async function runChainTier(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  call: PoolCall,
  ask: ChainInstruction,
  current: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
): Promise<TurnResult> {
  try {
    return await turnWithTimeout(
      tier.harness,
      {
        model: tier.model,
        ...(tier.effort ? { effort: tier.effort } : {}),
        cwd: spec.cwd,
        prompt: ask.prompt,
        ...(ask.onDelivered ? { onPromptDelivered: ask.onDelivered } : {}),
        ...(current && ask.denovoPrompt !== undefined
          ? { denovoPrompt: ask.denovoPrompt }
          : {}),
        ...(current ? { session: current } : {}),
        outcomePath,
        ...(spec.waitsPath ? { waitsPath: spec.waitsPath } : {}),
        env: {
          [LEASE_PRIORITY_ENV]: String(
            resolveLeasePriority(spec.leasePriority),
          ),
        },
        timeouts,
        silenceProbe: silenceProbeExchange(runtime.prompts),
        opaque: tier.opaque,
        pool: tierPool(runtime, tier, call),
        ...(spec.onLive ? { onLive: spec.onLive } : {}),
        ...(spec.signal ? { signal: spec.signal } : {}),
      },
      runtime.limits.timeoutSettleGraceMs !== undefined
        ? { graceMs: runtime.limits.timeoutSettleGraceMs }
        : {},
    );
  } finally {
    await reapSeamStrays();
  }
}

/** A quota stop records its pool in the launch's exhausted set. */
async function markTierQuota(
  runtime: KernelRuntime,
  tier: Tier,
  result: TurnResult,
): Promise<void> {
  if (result.stop.kind !== "infra" || result.stop.cause !== "quota") return;
  const pool = tierPoolKey(tier);
  const latch = latchQuotaStop(
    runtime.exhaustedPools,
    pool,
    runtime.configs.run,
    result.stop.details,
  );
  await markPoolExhausted({
    paths: runtime.paths,
    pools: runtime.exhaustedPools,
    pool,
    resetAt: latch.resetAt,
    ...(latch.probeStep !== undefined ? { probeStep: latch.probeStep } : {}),
  });
}

/**
 * Settles a probe in memory and in the store: a served one drops the latch
 * and any stored growth from the store too, so the next launch starts on a
 * pool known to work; an inconclusive one stores the grown wait instead,
 * so the next caller still waits and a relaunch keeps the grown wait
 * rather than resetting it. A quota answer already replaced the claim, so
 * nothing lands.
 */
async function settleProbe(
  runtime: KernelRuntime,
  pool: string,
  claim: PoolReset,
  served: boolean,
): Promise<void> {
  await settleStoredPoolProbe({
    paths: runtime.paths,
    pools: runtime.exhaustedPools,
    pool,
    claim,
    served,
    run: runtime.configs.run,
  });
}

/** Per-call machine-wide leases for turns without a caller-held slot. */
export function perCallTierSlots(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): TierSlotUse {
  let held: Lease | undefined;
  let heldKey: string | undefined;
  const release = (): void => {
    held?.releaseSync();
    held = undefined;
    heldKey = undefined;
  };
  const namesFor = (tier: Tier): readonly string[] =>
    turnSemaphoreNames(runtime.configs, spec.semaphores, tier);
  const optionsFor = (extra?: TurnLeaseOptions): TurnLeaseOptions => ({
    priority: spec.leasePriority,
    ...(spec.leaseWaitMs !== undefined ? { waitMs: spec.leaseWaitMs } : {}),
    ...(spec.waitsPath !== undefined ? { waitsPath: spec.waitsPath } : {}),
    ...extra,
  });
  return {
    tryUseTier: async (tier, options) => {
      const names = namesFor(tier);
      const key = names.join("\0");
      if (heldKey === key) return true;
      release();
      if (!turnLeaseNeeded(runtime, names)) {
        heldKey = key;
        return true;
      }
      const lease = await tryAcquireTurnLease(
        runtime,
        names,
        optionsFor(options),
      );
      if (lease === undefined) return false;
      held = lease;
      heldKey = key;
      return true;
    },
    useTier: async (tier, signal, options) => {
      const names = namesFor(tier);
      const key = names.join("\0");
      if (heldKey === key) return;
      release();
      if (!turnLeaseNeeded(runtime, names)) {
        heldKey = key;
        return;
      }
      const opts = optionsFor(options);
      const lease = await endedByStop(
        runtime,
        signal ?? opts.signal,
        (waitSignal) =>
          acquireTurnLease(runtime, names, { ...opts, signal: waitSignal }),
      );
      held = lease;
      heldKey = lease === undefined ? undefined : key;
    },
    currentLease: () => held,
    releaseAfterCall: release,
  };
}

/** A turn whose lease failed never reached the harness, so it has zero usage. */
export function leaseFailedResult(
  spec: AgentTurnSpec,
  stop: TurnResult["stop"],
): TurnResult {
  return {
    stop,
    text: "",
    usage: zeroUsage(),
    model: spec.target.model,
    attempts: [],
  };
}

/** Known lease-acquire failures, mapped to a turn result or a silent skip. */
export function tierLeaseFailure(
  spec: AgentTurnSpec,
  waitSignal: AgentTurnSpec["waitSignal"] | AgentTurnSpec["signal"],
  error: unknown,
): { handled: true; result: TurnResult | undefined } | { handled: false } {
  if (error instanceof LeaseAbortedError)
    // A wait the caller did not abort was ended by STOP: nothing runs.
    return {
      handled: true,
      result: waitSignal?.aborted
        ? leaseFailedResult(spec, { kind: "cancelled" })
        : undefined,
    };
  if (error instanceof LeaseWaitTimeoutError)
    return {
      handled: true,
      result: leaseFailedResult(spec, {
        kind: "infra",
        cause: "lease-wait",
        details: error.message,
      }),
    };
  if (error instanceof LeaseTierOrderError)
    return {
      handled: true,
      result: leaseFailedResult(spec, {
        kind: "infra",
        cause: "crash",
        details: error.message,
      }),
    };
  return { handled: false };
}

/**
 * One tier call with its pool decision: a latched pool makes no call, and a
 * probe is settled before the chain reads the next tier. A quota answer has
 * already replaced the claim with its own reset, so settling keeps it.
 * The slot's held lease covers the call and is released by its owner.
 */
export async function runTierCall(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  slots: TierSlotUse,
  tier: Tier,
  call: PoolCall,
  tierAsk: ChainInstruction,
  current: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
  stillWanted: () => boolean,
): Promise<TurnResult | undefined> {
  const pool = tierPoolKey(tier);
  const lease = slots.currentLease();
  let result: TurnResult;
  try {
    // The grant can follow a long wait: STOP or another leg's latch may have landed.
    if (!stillWanted()) {
      if (call.kind === "probe")
        await settleProbe(runtime, pool, call.claim, false);
      return undefined;
    }
    result = await runWithLeaseContext(lease, () =>
      runChainTier(
        runtime,
        spec,
        tier,
        call,
        tierAsk,
        current,
        outcomePath,
        timeouts,
      ),
    );
  } catch (err) {
    if (call.kind === "probe")
      await settleProbe(runtime, pool, call.claim, false);
    throw err;
  }
  await markTierQuota(runtime, tier, result);
  if (call.kind === "probe")
    await settleProbe(runtime, pool, call.claim, result.stop.kind !== "infra");
  return result;
}
