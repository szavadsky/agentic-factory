/**
 * Launch-level bounds and graceful stop-file checks shared across the goal
 * loop, boundary turns, agent turns, and dispatch.
 */
import fs from "node:fs";
import path from "node:path";
import { makeCause } from "./cause.js";
import {
  fallbackChangesPrimary,
  fallbackTierSubscription,
} from "./flow-context-targets.js";
import { loadPriceTable } from "./openrouter.js";
import {
  aliasEffortLevels,
  compactSpend,
  pricedRecord,
  type PriceTable,
} from "./pricing.js";
import type { InfraWaitStop } from "./launch-types.js";
import type { DrainController } from "./signals.js";
import type { AliasConfig, Cause, KernelRuntime, StepRecord } from "./types.js";

/** Default pause between retries in `wait-and-retry` infra mode. */
export const DEFAULT_INFRA_RETRY_MS = 5_000;

/** Chunk size when sleeping on real timers so a stop file or signal wakes promptly. */
const REAL_WAIT_CHUNK_MS = 1_000;

interface TierSub {
  harness: string;
  model: string;
  subscription?: string;
}

/** Canonical stop-file path for this launch; defaults to `<goalDir>/STOP`. */
export function stopFilePath(
  runtime: Pick<KernelRuntime, "stopFile" | "paths">,
): string {
  return runtime.stopFile ?? path.join(runtime.paths.goalDir, "STOP");
}

/** True when the operator's stop file exists on disk. */
export function hasStopFile(
  runtime: Pick<KernelRuntime, "stopFile" | "paths">,
): boolean {
  return fs.existsSync(stopFilePath(runtime));
}

export function stopFileCause(
  runtime: Pick<KernelRuntime, "stopFile" | "paths">,
): Cause {
  return makeCause("boundary", `stop file present: ${stopFilePath(runtime)}`);
}

/**
 * Dollars spent by settled agent records created during this launch, plus the
 * compaction spend of any other settled record.
 */
export function launchSpend(
  records: readonly StepRecord[],
  afterSeq: number,
  prices: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): number {
  let usd = 0;
  for (const rec of records) {
    if (rec.seq <= afterSeq || !rec.endedAt) continue;
    const cost =
      rec.actor === "agent"
        ? pricedRecord(rec, prices, priceIds, effortLevels).usage.costUsd
        : compactSpend(rec, prices, priceIds, effortLevels)?.cost;
    if (cost !== undefined) usd += cost;
  }
  return usd;
}

function collectAliasSubscriptions(
  aliases: Record<string, AliasConfig>,
  aliasName: string,
  visited: Set<string>,
  out: TierSub[],
): void {
  if (visited.has(aliasName)) return;
  visited.add(aliasName);
  const alias = aliases[aliasName];
  if (!alias) return;
  out.push({
    harness: alias.harness,
    model: alias.model,
    ...(alias.subscription ? { subscription: alias.subscription } : {}),
  });
  for (const fallback of alias.fallbacks ?? []) {
    if ("alias" in fallback) {
      collectAliasSubscriptions(aliases, fallback.alias, visited, out);
      continue;
    }
    const changesPrimary = fallbackChangesPrimary(fallback, {
      harness: alias.harness,
      model: alias.model,
    });
    const subscription = fallbackTierSubscription(
      fallback,
      alias.subscription,
      changesPrimary,
    );
    out.push({
      harness: fallback.harness ?? alias.harness,
      model: fallback.model,
      ...(subscription ? { subscription } : {}),
    });
  }
}

function attemptUsesSubscription(
  tiers: readonly TierSub[],
  modelId: string,
  harnessId?: string,
): boolean {
  const match = tiers.find(
    (tier) =>
      tier.model === modelId &&
      (harnessId === undefined || tier.harness === harnessId),
  );
  return match?.subscription !== undefined;
}

/** Subscription-backed calls recorded by one settled agent record. */
export function recordSubscriptionUse(
  rec: StepRecord,
  aliases: Record<string, AliasConfig>,
): number {
  if (rec.actor !== "agent" || !rec.endedAt || !rec.alias) return 0;
  if (rec.stop?.kind === "infra" && rec.stop.cause === "unavailable") return 0;
  const tiers: TierSub[] = [];
  collectAliasSubscriptions(aliases, rec.alias, new Set(), tiers);
  if (tiers.length === 0) return 0;
  if (rec.attempts && rec.attempts.length > 0) {
    let used = 0;
    for (const attempt of rec.attempts) {
      if (attemptUsesSubscription(tiers, attempt.model.id, attempt.harness)) {
        used += 1;
      }
    }
    return used;
  }
  if (rec.model?.id) {
    return attemptUsesSubscription(tiers, rec.model.id) ? 1 : 0;
  }
  return tiers[0]?.subscription !== undefined ? 1 : 0;
}

/** Total subscription-backed agent calls made during this launch. */
export function launchSubscriptionUse(
  records: readonly StepRecord[],
  afterSeq: number,
  aliases: Record<string, AliasConfig>,
): number {
  let total = 0;
  for (const rec of records) {
    if (rec.seq <= afterSeq) continue;
    total += recordSubscriptionUse(rec, aliases);
  }
  return total;
}

/** First exceeded launch-level bound (wall clock, USD, or subscription use), if any. */
export async function launchBoundCause(opts: {
  runtime: KernelRuntime;
  records: readonly StepRecord[];
  launchStartedAt?: number;
  launchSeqAfter?: number;
  prices?: PriceTable;
}): Promise<Cause | undefined> {
  const { runtime, records } = opts;
  const { limits } = runtime;
  const afterSeq = opts.launchSeqAfter ?? 0;
  if (limits.launchWallMs !== undefined && opts.launchStartedAt !== undefined) {
    const elapsed = (runtime.now ?? Date.now)() - opts.launchStartedAt;
    if (elapsed >= limits.launchWallMs) {
      return makeCause(
        "budget",
        `launch wall limit ${limits.launchWallMs}ms reached`,
      );
    }
  }
  if (limits.usd !== undefined) {
    const prices = opts.prices ?? (await loadPriceTable(runtime.priceSource));
    const spent = launchSpend(
      records,
      afterSeq,
      prices,
      runtime.configs.run.priceIds,
      aliasEffortLevels(runtime.configs.run),
    );
    if (spent >= limits.usd) {
      return makeCause(
        "budget",
        `launch USD limit $${limits.usd.toFixed(4)} reached (spent $${spent.toFixed(4)})`,
      );
    }
  }
  if (limits.subscriptionUse !== undefined) {
    const used = launchSubscriptionUse(
      records,
      afterSeq,
      runtime.configs.run.aliases,
    );
    if (used >= limits.subscriptionUse) {
      return makeCause(
        "budget",
        `launch subscription-use limit ${limits.subscriptionUse} reached (used ${used})`,
      );
    }
  }
  return undefined;
}

/** Returns the stop-file or launch-bound stop reason when either applies. */
export async function launchStopOrBound(opts: {
  runtime: KernelRuntime;
  records: readonly StepRecord[];
  launchStartedAt?: number;
  launchSeqAfter?: number;
}): Promise<{ ended: "stop-file" | "launch-bound"; cause: Cause } | undefined> {
  if (hasStopFile(opts.runtime)) {
    return { ended: "stop-file", cause: stopFileCause(opts.runtime) };
  }
  const bound = await launchBoundCause(opts);
  return bound ? { ended: "launch-bound", cause: bound } : undefined;
}

/** Remaining ms until the earliest future pool reset, or the configured retry interval. */
export function infraWaitMs(runtime: KernelRuntime, now = Date.now()): number {
  const fallback = runtime.limits.infraRetryMs ?? DEFAULT_INFRA_RETRY_MS;
  let earliestReset: number | undefined;
  for (const latch of runtime.exhaustedPools.values()) {
    if (latch.probing === true || latch.resetAt <= now) continue;
    const delta = latch.resetAt - now;
    if (earliestReset === undefined || delta < earliestReset) {
      earliestReset = delta;
    }
  }
  return earliestReset ?? fallback;
}

/**
 * Waits out an infrastructure pause in `wait-and-retry` mode, stopping early
 * when the stop file appears, a signal arrives, or the launch wall bound runs out.
 */
export async function waitForInfraRetry(opts: {
  runtime: KernelRuntime;
  signals?: DrainController;
  launchStartedAt?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<InfraWaitStop> {
  const { runtime, signals, launchStartedAt, sleep } = opts;
  const now = runtime.now ?? Date.now;
  const checkInterrupted = (): InfraWaitStop | undefined => {
    if (signals?.shouldStop()) return "interrupted";
    if (hasStopFile(runtime)) return "stop-file";
    if (
      runtime.limits.launchWallMs !== undefined &&
      launchStartedAt !== undefined &&
      now() - launchStartedAt >= runtime.limits.launchWallMs
    ) {
      return "wall";
    }
    return undefined;
  };
  const immediate = checkInterrupted();
  if (immediate) return immediate;

  let waitMs = infraWaitMs(runtime);
  if (
    runtime.limits.launchWallMs !== undefined &&
    launchStartedAt !== undefined
  ) {
    const remainingWall =
      runtime.limits.launchWallMs - (now() - launchStartedAt);
    if (remainingWall <= 0) return "wall";
    waitMs = Math.min(waitMs, remainingWall);
  }
  if (sleep) {
    await sleep(waitMs);
    return checkInterrupted() ?? "retry";
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const chunk = Math.min(
      REAL_WAIT_CHUNK_MS,
      Math.max(1, deadline - Date.now()),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, chunk));
    const interrupted = checkInterrupted();
    if (interrupted) return interrupted;
  }
  return checkInterrupted() ?? "retry";
}
