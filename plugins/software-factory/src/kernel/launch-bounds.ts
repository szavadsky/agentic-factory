/**
 * Launch-level bounds and graceful stop-file checks shared across the goal
 * loop, boundary turns, agent turns, and dispatch.
 */
import fs from "node:fs";
import path from "node:path";
import { aliasTiers } from "./alias-tiers.js";
import { makeCause } from "./cause.js";
import { loadPriceTable } from "./openrouter.js";
import {
  aliasEffortLevels,
  compactSpend,
  pricedRecord,
  type PriceTable,
} from "./pricing.js";
import type { InfraWaitStop } from "./launch-types.js";
import type { DrainController } from "./signals.js";
import { defaultSleep } from "./sleep.js";
import type {
  AliasConfig,
  AliasTier,
  Cause,
  KernelRuntime,
  StepRecord,
} from "./types.js";

/**
 * Default pause between retries in `wait-and-retry` infra mode, and the
 * default cooldown before recovering a non-quota tier.
 */
export const DEFAULT_INFRA_RETRY_MS = 5_000;

/** Effective infra retry interval: the configured override, or the default. */
export function effectiveInfraRetryMs(
  runtime: Pick<KernelRuntime, "limits">,
): number {
  return runtime.limits.infraRetryMs ?? DEFAULT_INFRA_RETRY_MS;
}

/**
 * Default total time a launch may spend waiting out infrastructure outages
 * across all wait-and-retry pauses before ending resumably.
 */
export const DEFAULT_INFRA_WAIT_MS = 10 * 60_000;

/** Total infra waiting already spent by one launch; keyed by the launch's runtime. */
const infraWaitSpent = new WeakMap<KernelRuntime, number>();

/** Effective total infra-wait limit: the configured override, or the default. */
export function effectiveInfraWaitMs(
  runtime: Pick<KernelRuntime, "limits">,
): number {
  return runtime.limits.infraWaitMs ?? DEFAULT_INFRA_WAIT_MS;
}

/** Remaining total infra-wait budget for this launch, in ms. */
export function infraWaitRemainingMs(runtime: KernelRuntime): number {
  return Math.max(
    0,
    effectiveInfraWaitMs(runtime) - (infraWaitSpent.get(runtime) ?? 0),
  );
}

export function chargeInfraWait(runtime: KernelRuntime, ms: number): void {
  infraWaitSpent.set(runtime, (infraWaitSpent.get(runtime) ?? 0) + ms);
}

/** Operator-facing text for the launch's infra-wait limit. */
export function infraWaitLimitDetail(runtime: KernelRuntime): string {
  const seconds = effectiveInfraWaitMs(runtime) / 1000;
  const shown = Number.isInteger(seconds)
    ? String(seconds)
    : String(Number(seconds.toFixed(3)));
  return `launch infra-wait limit ${shown}s reached`;
}

/** The full resumable stop message when the infra-wait limit ends the launch. */
export function infraWaitLimitMessage(runtime: KernelRuntime): string {
  return `${infraWaitLimitDetail(runtime)}; relaunch to retry`;
}

/**
 * Sleeps out a transient infra backoff within this launch's remaining total
 * infra-wait budget. Returns `limit` when the budget truncates or is spent.
 */
export async function waitInfraBackoff(
  runtime: KernelRuntime,
  ms: number,
  sleep?: (ms: number) => Promise<void>,
): Promise<"slept" | "limit"> {
  const remaining = infraWaitRemainingMs(runtime);
  if (remaining <= 0) return "limit";
  const allowed = Math.min(ms, remaining);
  if (allowed > 0) {
    await (sleep ?? defaultSleep)(allowed);
    chargeInfraWait(runtime, allowed);
  }
  return allowed < ms ? "limit" : "slept";
}

/** Chunk size when sleeping on real timers so a stop file or signal wakes promptly. */
const REAL_WAIT_CHUNK_MS = 1_000;

/** Canonical stop-file path for this launch; defaults to `<goalDir>/STOP`. */
function stopFilePath(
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

function attemptUsesSubscription(
  tiers: readonly AliasTier[],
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
function recordSubscriptionUse(
  rec: StepRecord,
  aliases: Record<string, AliasConfig>,
): number {
  if (rec.actor !== "agent" || !rec.endedAt || !rec.alias) return 0;
  // Neither cause reached a harness.
  const cause = rec.stop?.kind === "infra" ? rec.stop.cause : undefined;
  if (cause === "unavailable" || cause === "lease-wait") return 0;
  // A record from an earlier config: its alias names no ladder today.
  if (!aliases[rec.alias]) return 0;
  const tiers = aliasTiers(aliases, rec.alias);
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

function matchingSubscriptionUse(
  records: readonly StepRecord[],
  aliases: Record<string, AliasConfig>,
  include: (rec: StepRecord) => boolean,
): number {
  let total = 0;
  for (const rec of records) {
    if (include(rec)) total += recordSubscriptionUse(rec, aliases);
  }
  return total;
}

/** Total subscription-backed agent calls made during this launch. */
function launchSubscriptionUse(
  records: readonly StepRecord[],
  afterSeq: number,
  aliases: Record<string, AliasConfig>,
): number {
  return matchingSubscriptionUse(records, aliases, (rec) => rec.seq > afterSeq);
}

/** Total subscription-backed agent calls recorded in one iteration. */
export function iterationSubscriptionUse(
  records: readonly StepRecord[],
  iteration: number,
  aliases: Record<string, AliasConfig>,
): number {
  return matchingSubscriptionUse(
    records,
    aliases,
    (rec) => rec.iteration === iteration,
  );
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
function infraWaitMs(runtime: KernelRuntime, now = Date.now()): number {
  const fallback = effectiveInfraRetryMs(runtime);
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
 * when the stop file appears, a signal arrives, the launch wall bound runs out,
 * or the launch's total infra-wait limit is exhausted.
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

  const remainingBudget = infraWaitRemainingMs(runtime);
  if (remainingBudget <= 0) return "limit";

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
  const allowed = Math.min(waitMs, remainingBudget);
  if (allowed <= 0) return "limit";
  const truncated = allowed < waitMs;
  if (sleep) {
    await sleep(allowed);
    chargeInfraWait(runtime, allowed);
    const after = checkInterrupted();
    if (after) return after;
    return truncated ? "limit" : "retry";
  }
  const deadline = Date.now() + allowed;
  while (Date.now() < deadline) {
    const chunk = Math.min(
      REAL_WAIT_CHUNK_MS,
      Math.max(1, deadline - Date.now()),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, chunk));
    chargeInfraWait(runtime, chunk);
    const interrupted = checkInterrupted();
    if (interrupted) return interrupted;
  }
  const after = checkInterrupted();
  if (after) return after;
  return truncated ? "limit" : "retry";
}
