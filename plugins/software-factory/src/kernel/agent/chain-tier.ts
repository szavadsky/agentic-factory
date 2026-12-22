/** One tier call: its quota pool, semaphore, harness dispatch and probe/quota settling. */

import path from "node:path";
import { reapSeamStrays } from "../../core/seam-processes.js";
import type { Release } from "../../core/semaphores-types.js";
import type { PoolLatch, SessionRef, TurnResult } from "../../harness/types.js";
import { tierPoolKey } from "../flow-context.js";
import type { TierSlotUse } from "../flow-types.js";
import {
  latchPool,
  markPoolExhausted,
  type PoolCall,
  type PoolReset,
  poolExhausted,
  poolResetAt,
  settlePoolProbe,
  writePoolResets,
} from "../quota-pools.js";
import { semaphoresFor, turnSemaphoreNames } from "../semaphores.js";
import type { Timeouts } from "../types/flow.js";
import type { KernelRuntime } from "../types.js";
import { turnWithTimeout } from "./turn-timeout.js";
import type { AgentTurnSpec, ChainInstruction, Tier } from "./types.js";

/**
 * The tier's opaque options plus this turn's own. Objects merge, so a steered
 * architect's agent definitions ride along with an acpx tier's config instead
 * of replacing it; a non-object on either side wins over the merge.
 */
function turnOpaque(tier: unknown, turn: unknown): unknown {
  if (turn === undefined) return tier;
  if (
    tier !== null &&
    turn !== null &&
    typeof tier === "object" &&
    typeof turn === "object" &&
    !Array.isArray(tier) &&
    !Array.isArray(turn)
  ) {
    return { ...tier, ...turn };
  }
  return turn;
}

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
    dead: (stop) =>
      latchPool(
        runtime.exhaustedPools,
        pool,
        poolResetAt(
          runtime.configs.run,
          Date.now(),
          stop.kind === "infra" ? stop.details : undefined,
          pool,
        ),
      ),
  };
}

/** Goal-checkout turns (boundary, PM, ingestion) write artifacts into `goalDir`. */
function goalCheckoutAddDirs(
  runtime: KernelRuntime,
  cwd: string,
): string[] | undefined {
  if (path.resolve(cwd) !== path.resolve(runtime.paths.goalCheckout))
    return undefined;
  const goalDir = path.resolve(runtime.store.goalDir);
  const rel = path.relative(path.resolve(cwd), goalDir);
  return rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))
    ? [goalDir]
    : undefined;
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
  const addDirs = [
    ...(goalCheckoutAddDirs(runtime, spec.cwd) ?? []),
    ...(spec.launchFolder !== undefined ? [spec.launchFolder] : []),
    ...(spec.extraDirs ?? []),
  ];
  const trustedDirs = addDirs.length > 0 ? [...new Set(addDirs)] : undefined;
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
        ...(trustedDirs ? { addDirs: trustedDirs } : {}),
        records: {
          root: runtime.paths.recordsRoot,
          grant:
            runtime.configs.process.recordsGrant?.includes(spec.meta.step) ??
            false,
        },
        timeouts,
        opaque: turnOpaque(tier.opaque, spec.opaque),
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
  await markPoolExhausted({
    paths: runtime.paths,
    pools: runtime.exhaustedPools,
    pool,
    resetAt: poolResetAt(
      runtime.configs.run,
      Date.now(),
      result.stop.details,
      pool,
    ),
  });
}

/**
 * Settles a probe: a served one drops the latch from the store too, so the next
 * launch starts on a pool known to work; an inconclusive after a throw leaves
 * the pool due. A quota answer already replaced the claim, so nothing lands.
 */
async function settleProbe(
  runtime: KernelRuntime,
  pool: string,
  claim: PoolReset,
  served: boolean,
): Promise<void> {
  const settled = settlePoolProbe(runtime.exhaustedPools, pool, claim, served);
  if (settled && served)
    await writePoolResets(runtime.paths, runtime.exhaustedPools);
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
): Promise<TurnResult> {
  const pool = tierPoolKey(tier);
  let result: TurnResult;
  try {
    result = await runChainTier(
      runtime,
      spec,
      tier,
      call,
      tierAsk,
      current,
      outcomePath,
      timeouts,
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
