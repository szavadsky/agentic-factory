import fs from "node:fs";
import path from "node:path";
import { holderGone, withLock } from "@osdlc/file-lock";
import yaml from "yaml";
import { z } from "zod";
import { writeTextSync } from "../core/atomic-write.js";
import { isENOENT } from "../core/fs.js";
import { readText } from "../core/records/io.js";
import { statedWaitMs } from "../harness/stated-wait.js";
import { parseRecord } from "./findings.js";
import type { GoalPaths, RunConfig } from "./types.js";
import type { PoolCall, PoolReset, PoolResets } from "./quota-pools-types.js";
export type { PoolCall, PoolReset } from "./quota-pools-types.js";

/**
 * Minutes a pool stays skipped after a quota stop when neither the stop's
 * reset text nor the run config names a window. The harness contract carries a
 * provider reset only when the provider states one, so five hours is the
 * shortest common subscription window and the fallback.
 */
export const DEFAULT_POOL_RESET_MINUTES = 300;

/** The first wait before probing a pool quarantined without a stated reset. */
const INITIAL_POOL_PROBE_MINUTES = 1;

const QUOTA_POOLS_FILE = "quota-pools.yaml";
const QUOTA_PROBES_FILE = "quota-probes.yaml";
const QUOTA_POOLS_LOCK = "quota-pools.lock";

const poolsFileSchema = z
  .object({
    pools: z.record(
      z.string(),
      z.object({ resetAt: z.string().min(1) }).strict(),
    ),
  })
  .strict();

const probesFileSchema = z
  .object({
    probes: z.record(
      z.string(),
      z.object({ step: z.number().int().nonnegative() }).strict(),
    ),
  })
  .strict();

/** A quota pool store file the session store cannot read. */
class QuotaPoolsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaPoolsError";
  }
}

/**
 * `quota-pools.yaml` at the root of the machine's session store:
 * `<sessions.dir>/quota-pools.yaml`. Pool keys name subscriptions or
 * harness+model combinations, not goals, so one file carries every goal's
 * latch: a pool a goal exhausted is skipped by the next goal on this machine
 * and outlives the launch and the goal that recorded it.
 */
export function quotaPoolsPath(paths: Pick<GoalPaths, "sessionsDir">): string {
  return path.join(paths.sessionsDir, QUOTA_POOLS_FILE);
}

/**
 * `quota-probes.yaml` beside the pool latches keeps each pool's unstated probe
 * growth. The older running build reads `quota-pools.yaml` strictly, so probe
 * state never enters that file.
 */
export function quotaProbesPath(paths: Pick<GoalPaths, "sessionsDir">): string {
  return path.join(paths.sessionsDir, QUOTA_PROBES_FILE);
}

function storeError(
  file: string,
  parsed:
    | { kind: "yaml"; message: string }
    | { kind: "schema"; findings: string[] },
): QuotaPoolsError {
  return new QuotaPoolsError(
    parsed.kind === "yaml"
      ? `${file} is not valid YAML: ${parsed.message}`
      : `${file} is invalid: ${parsed.findings.join("; ")}`,
  );
}

function parsePoolsText(file: string, text: string): PoolResets {
  const parsed = parseRecord(text, poolsFileSchema);
  if (!parsed.ok) throw storeError(file, parsed);
  const pools: PoolResets = new Map();
  for (const [pool, entry] of Object.entries(parsed.data.pools)) {
    const resetAt = Date.parse(entry.resetAt);
    if (!Number.isFinite(resetAt)) {
      throw new QuotaPoolsError(
        `${file}: pool "${pool}" has an unreadable resetAt "${entry.resetAt}"`,
      );
    }
    pools.set(pool, { resetAt });
  }
  return pools;
}

function parseProbesText(file: string, text: string): Map<string, number> {
  const parsed = parseRecord(text, probesFileSchema);
  if (!parsed.ok) throw storeError(file, parsed);
  const probes = new Map<string, number>();
  for (const [pool, entry] of Object.entries(parsed.data.probes)) {
    probes.set(pool, entry.step);
  }
  return probes;
}

async function readOptionalText(file: string): Promise<string | undefined> {
  try {
    return await readText(file);
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
}

function readOptionalTextSync(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
}

function attachProbeSteps(
  pools: PoolResets,
  steps: ReadonlyMap<string, number>,
): void {
  for (const [pool, step] of steps) {
    const latch = pools.get(pool);
    if (latch !== undefined) latch.probeStep = step;
  }
}

function readPoolStoreSync(paths: Pick<GoalPaths, "sessionsDir">): PoolResets {
  const file = quotaPoolsPath(paths);
  const text = readOptionalTextSync(file);
  const pools =
    text === undefined
      ? new Map<string, PoolReset>()
      : parsePoolsText(file, text);
  const probeFile = quotaProbesPath(paths);
  const probeText = readOptionalTextSync(probeFile);
  if (probeText !== undefined) {
    attachProbeSteps(pools, parseProbesText(probeFile, probeText));
  }
  return pools;
}

/**
 * The machine's pool latches. A missing file is an empty set. A latch whose
 * reset already passed stays, because it means the pool's next call is its one
 * probe; only a served probe clears it.
 */
export async function loadPoolResets(
  paths: Pick<GoalPaths, "sessionsDir">,
): Promise<PoolResets> {
  const file = quotaPoolsPath(paths);
  const text = await readOptionalText(file);
  const pools =
    text === undefined
      ? new Map<string, PoolReset>()
      : parsePoolsText(file, text);
  const probeFile = quotaProbesPath(paths);
  const probeText = await readOptionalText(probeFile);
  if (probeText !== undefined) {
    attachProbeSteps(pools, parseProbesText(probeFile, probeText));
  }
  return pools;
}

/**
 * True while the pool serves no one: its reset time is ahead, or a probe is in
 * flight. An unknown pool is available.
 */
export function poolExhausted(
  pools: ReadonlyMap<string, PoolReset>,
  pool: string,
  now = Date.now(),
): boolean {
  const stored = pools.get(pool);
  return (
    stored !== undefined && (stored.probing === true || stored.resetAt > now)
  );
}

/**
 * Decides one tier call for `pool`: a latch refuses it, and a latch whose
 * interval has passed yields exactly one probe. The claim lands in memory
 * before the call, so every other leg reads the pool as latched and the pool
 * is probed once per interval instead of by every turn that finds it due.
 */
export function takePoolCall(
  pools: PoolResets,
  pool: string,
  now = Date.now(),
): PoolCall {
  const stored = pools.get(pool);
  if (stored === undefined) return { kind: "free" };
  if (stored.probing === true || stored.resetAt > now)
    return { kind: "latched" };
  const claim: PoolReset = {
    resetAt: stored.resetAt,
    probing: true,
    ...(stored.probeStep !== undefined ? { probeStep: stored.probeStep } : {}),
  };
  pools.set(pool, claim);
  return { kind: "probe", claim };
}

/** Minutes before the next probe at growth `step`: minutes first, doubling to the pool interval. */
function probeWaitMinutes(
  run: Pick<RunConfig, "quota">,
  pool: string,
  step: number,
): number {
  const cap = poolResetMinutes(run, pool);
  return Math.min(cap, INITIAL_POOL_PROBE_MINUTES * 2 ** step);
}

function statedResetAt(
  run: Pick<RunConfig, "quota">,
  statedMs: number,
  now: number,
): number {
  const cap = run.quota?.maxResetMinutes;
  const wait = cap === undefined ? statedMs : Math.min(statedMs, cap * 60_000);
  return now + wait;
}

/**
 * Settles a probe: a served probe clears the latch, an inconclusive one latches
 * the next grew wait so the next caller waits instead of probing at once, and a
 * quota stop has already replaced the claim with its own reset. A later latch
 * another leg stored is never dropped. Returns whether the claim was still the
 * pool's state.
 */
export function settlePoolProbe(
  pools: PoolResets,
  pool: string,
  claim: PoolReset,
  served: boolean,
  run: Pick<RunConfig, "quota"> = {},
  now = Date.now(),
): boolean {
  if (pools.get(pool) !== claim) return false;
  if (served) {
    pools.delete(pool);
    return true;
  }
  const step = claim.probeStep === undefined ? 0 : claim.probeStep + 1;
  pools.set(pool, {
    resetAt: now + probeWaitMinutes(run, pool, step) * 60_000,
    probeStep: step,
  });
  return true;
}

/**
 * The pool's retry interval in minutes: its `quota.perSubscription` entry when
 * the run config names one, else `quota.resetMinutes`, else the common
 * subscription window.
 */
export function poolResetMinutes(
  run: Pick<RunConfig, "quota">,
  pool: string,
): number {
  return (
    run.quota?.perSubscription?.[pool] ??
    run.quota?.resetMinutes ??
    DEFAULT_POOL_RESET_MINUTES
  );
}

/**
 * The reset time a quota stop stores: the provider's stated wait when the
 * stop text names one (`Resets in 130h19m23s` or `retry-after-ms=38240413`),
 * capped by `quota.maxResetMinutes` when the run config sets a cap; otherwise
 * the first probe wait in minutes. An unparseable text falls back like no text
 * at all.
 */
export function poolResetAt(
  run: Pick<RunConfig, "quota">,
  now = Date.now(),
  resetText?: string,
  pool = "",
): number {
  const stated = statedWaitMs(resetText);
  if (stated !== undefined) return statedResetAt(run, stated, now);
  return now + probeWaitMinutes(run, pool, 0) * 60_000;
}

/**
 * Latches a pool for a quota stop. A stated reset wins and clears growth; an
 * unstated stop advances the probe wait from one minute by doubling up to the
 * pool's interval, leaving an already-future latch (a repeated call for the
 * same stop) unchanged so one stop does not grow twice.
 */
export function latchQuotaStop(
  pools: PoolResets,
  pool: string,
  run: Pick<RunConfig, "quota">,
  resetText?: string,
  now = Date.now(),
): PoolReset {
  const stored = pools.get(pool);
  const stated = statedWaitMs(resetText);
  if (stated !== undefined) {
    const resetAt = statedResetAt(run, stated, now);
    if (
      stored !== undefined &&
      stored.probing !== true &&
      stored.resetAt > resetAt
    )
      return stored;
    const latch: PoolReset = { resetAt };
    pools.set(pool, latch);
    return latch;
  }
  if (stored !== undefined && stored.probing !== true && stored.resetAt > now)
    return stored;
  const step = stored?.probeStep === undefined ? 0 : stored.probeStep + 1;
  const latch: PoolReset = {
    resetAt: now + probeWaitMinutes(run, pool, step) * 60_000,
    probeStep: step,
  };
  pools.set(pool, latch);
  return latch;
}

/**
 * Latches `pool` until the later of any stored reset and `resetAt`, and returns
 * the stored reset time. A probe's claim is no reset evidence, so a quota
 * answer replaces it: a stated reset shorter than the interval wins.
 * Synchronous, so a reader sees the latch before any write.
 */
export function latchPool(
  pools: PoolResets,
  pool: string,
  resetAt: number,
  probeStep?: number,
): number {
  const stored = pools.get(pool);
  if (
    stored !== undefined &&
    stored.probing !== true &&
    stored.resetAt >= resetAt
  ) {
    return stored.resetAt;
  }
  const latch: PoolReset = {
    resetAt,
    ...(probeStep !== undefined ? { probeStep } : {}),
  };
  pools.set(pool, latch);
  return resetAt;
}

function mergeLatch(
  existing: PoolReset | undefined,
  incoming: PoolReset,
): PoolReset {
  if (existing === undefined) return incoming;
  if (incoming.resetAt > existing.resetAt) return incoming;
  if (incoming.resetAt < existing.resetAt) return existing;
  const incomingStep = incoming.probeStep ?? -1;
  const existingStep = existing.probeStep ?? -1;
  return incomingStep >= existingStep ? incoming : existing;
}

function writePoolStoreSync(
  paths: Pick<GoalPaths, "sessionsDir">,
  pools: PoolResets,
): void {
  const stored: Record<string, { resetAt: string }> = {};
  const probes: Record<string, { step: number }> = {};
  for (const [pool, latch] of pools) {
    stored[pool] = { resetAt: new Date(latch.resetAt).toISOString() };
    if (latch.probeStep !== undefined) probes[pool] = { step: latch.probeStep };
  }
  writeTextSync(quotaProbesPath(paths), yaml.stringify({ probes }));
  writeTextSync(quotaPoolsPath(paths), yaml.stringify({ pools: stored }));
}

async function updatePoolStore(
  paths: Pick<GoalPaths, "sessionsDir">,
  apply: (pools: PoolResets) => void,
): Promise<void> {
  await fs.promises.mkdir(paths.sessionsDir, { recursive: true });
  withLock(
    path.join(paths.sessionsDir, QUOTA_POOLS_LOCK),
    () => {
      const pools = readPoolStoreSync(paths);
      apply(pools);
      writePoolStoreSync(paths, pools);
    },
    { isStale: holderGone((holder) => [holder.pid]) },
  );
}

/**
 * Writes every latch in `pools`, merging with the entries other kernels stored
 * on disk so two launches never overwrite each other's pools or probe growth.
 * Ordering is by latched reset; a tie keeps the higher growth step.
 */
export async function writePoolResets(
  paths: Pick<GoalPaths, "sessionsDir">,
  pools: PoolResets,
): Promise<void> {
  await updatePoolStore(paths, (stored) => {
    for (const [pool, latch] of pools) {
      stored.set(pool, mergeLatch(stored.get(pool), latch));
    }
  });
}

/** Stores one pool's latch and growth, keeping other kernels' entries. */
export async function writePoolLatch(
  paths: Pick<GoalPaths, "sessionsDir">,
  pool: string,
  latch: PoolReset,
): Promise<void> {
  await writePoolResets(paths, new Map([[pool, latch]]));
}

/**
 * Clears a served pool's latch and growth. A newer latch another kernel stored
 * meanwhile stays.
 */
export async function clearPoolLatch(
  paths: Pick<GoalPaths, "sessionsDir">,
  pool: string,
  claim: Pick<PoolReset, "resetAt">,
): Promise<void> {
  await updatePoolStore(paths, (pools) => {
    const existing = pools.get(pool);
    if (existing === undefined || existing.resetAt > claim.resetAt) return;
    pools.delete(pool);
  });
}

/**
 * Settles a probe in memory and on disk: a served one clears the stored latch
 * and growth, an inconclusive one stores the grown wait so a relaunch keeps
 * it. A quota answer already replaced the claim, so nothing lands.
 */
export async function settleStoredPoolProbe(opts: {
  paths: Pick<GoalPaths, "sessionsDir">;
  pools: PoolResets;
  pool: string;
  claim: PoolReset;
  served: boolean;
  run: Pick<RunConfig, "quota">;
  now?: number;
}): Promise<boolean> {
  const settled = settlePoolProbe(
    opts.pools,
    opts.pool,
    opts.claim,
    opts.served,
    opts.run,
    opts.now,
  );
  if (!settled) return false;
  if (opts.served) {
    await clearPoolLatch(opts.paths, opts.pool, opts.claim);
    return true;
  }
  const latch = opts.pools.get(opts.pool);
  if (latch !== undefined) await writePoolLatch(opts.paths, opts.pool, latch);
  return true;
}

/**
 * Latches one pool and writes it, so a relaunch reads the same set. The latch
 * lands in memory before the file lock, so an in-flight reader sees the pool
 * dead without waiting for the write.
 */
export async function markPoolExhausted(opts: {
  paths: Pick<GoalPaths, "sessionsDir">;
  pools: PoolResets;
  pool: string;
  resetAt: number;
  probeStep?: number;
}): Promise<void> {
  latchPool(opts.pools, opts.pool, opts.resetAt, opts.probeStep);
  const latch = opts.pools.get(opts.pool);
  if (latch !== undefined) await writePoolLatch(opts.paths, opts.pool, latch);
}
