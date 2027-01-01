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
import type { Release } from "../../core/semaphores-types.js";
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
import {
  semaphoresFor,
  tierSemaphoreNames,
  turnBoundSemaphoreNames,
  turnSemaphoreNames,
} from "../semaphores.js";
import { silenceProbeExchange } from "../silence-probe.js";
import { acquireTurnLease, endedByStop } from "../turn-leases.js";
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

/** Per-call tier semaphores for turns without a caller-held lease. */
export function perCallTierSlots(
  runtime: KernelRuntime,
  stepSemaphores: readonly string[] | undefined,
): TierSlotUse {
  const semaphores = semaphoresFor(runtime.configs);
  let held: Release | undefined;
  const release = (): void => {
    held?.();
    held = undefined;
  };
  const namesFor = (tier: Tier): readonly string[] =>
    turnSemaphoreNames(runtime.configs, stepSemaphores, tier);
  return {
    tryUseTier: (tier) => {
      release();
      const hold = semaphores.tryAcquire(namesFor(tier));
      if (hold === undefined) return false;
      held = hold;
      return true;
    },
    useTier: async (tier, signal) => {
      release();
      held = await semaphores.acquire(namesFor(tier), signal);
    },
    releaseAfterCall: release,
  };
}

/** Semaphore names a turn lease holds for one tier call. */
function tierLeaseNames(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
): readonly string[] {
  const bounds = spec.tierSlots
    ? turnBoundSemaphoreNames(runtime.configs, spec.semaphores)
    : (spec.semaphores ?? []);
  return [...bounds, ...tierSemaphoreNames(runtime.configs, tier)];
}

/** A turn whose lease failed never reached the harness, so it has zero usage. */
function leaseFailedResult(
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
function tierLeaseFailure(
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
 */
export async function runTierCall(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  call: PoolCall,
  tierAsk: ChainInstruction,
  current: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
  stillWanted: () => boolean,
): Promise<TurnResult | undefined> {
  const pool = tierPoolKey(tier);
  const waitSignal = spec.waitSignal ?? spec.signal;
  let lease: Lease | undefined;
  try {
    lease = await endedByStop(runtime, waitSignal, (signal) =>
      acquireTurnLease(runtime, tierLeaseNames(runtime, spec, tier), {
        signal,
        ...(spec.waitsPath !== undefined ? { waitsPath: spec.waitsPath } : {}),
        ...(spec.leaseWaitMs !== undefined ? { waitMs: spec.leaseWaitMs } : {}),
        priority: spec.leasePriority,
      }),
    );
  } catch (err) {
    if (call.kind === "probe")
      await settleProbe(runtime, pool, call.claim, false);
    const failure = tierLeaseFailure(spec, waitSignal, err);
    if (failure.handled) return failure.result;
    throw err;
  }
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
  } finally {
    lease?.releaseSync();
  }
  await markTierQuota(runtime, tier, result);
  if (call.kind === "probe")
    await settleProbe(runtime, pool, call.claim, result.stop.kind !== "infra");
  return result;
}
