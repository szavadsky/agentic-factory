/** Machine-wide lease requests and acquisition for kernel turns and script work. */
import { resolveLeasePriority } from "../core/lease-priority.js";
import { currentLeaseTokens } from "../core/lease-context.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseTierOrderError,
  LeaseWaitTimeoutError,
  tryAcquireLease,
} from "../core/lease-store.js";
import type {
  Lease,
  LeaseSemaphoreRequest,
} from "../core/lease-store-types.js";
import { logger } from "../core/logger.js";
import { hasStopFile } from "./launch-bounds.js";
import { TURN_SEMAPHORE_TIER } from "../core/semaphores-types.js";
import { configuredSemaphoreLease } from "./semaphore-leases.js";
import { scriptSemaphoreNames } from "./semaphores.js";
import type { TaskActionResult } from "./flow-types.js";
import type { TurnLeaseOptions } from "./turn-leases-types.js";
import type { KernelRuntime } from "./types.js";

/** A turn's queue wait bound; reaching it is an infrastructure fault. */
export const TURN_LEASE_WAIT_MS = 24 * 60 * 60 * 1000;

/** How often a queued wait looks for the STOP file. */
const STOP_POLL_MS = 250;

/** Runs a queued wait that the STOP file ends too: what it waits for could no longer start. */
export async function endedByStop<T>(
  runtime: KernelRuntime,
  signal: AbortSignal | undefined,
  wait: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const watch = setInterval(() => {
    if (hasStopFile(runtime)) stop.abort();
  }, STOP_POLL_MS);
  try {
    return await wait(
      signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
    );
  } finally {
    clearInterval(watch);
  }
}

/** One lease request per semaphore among `names`, declared or implicit. */
export function turnLeaseRequests(
  runtime: KernelRuntime,
  names: readonly string[],
): LeaseSemaphoreRequest[] {
  const repoRoot =
    runtime.paths?.repoRoot ?? runtime.target?.root ?? process.cwd();
  const requests: LeaseSemaphoreRequest[] = [];
  for (const name of [...new Set(names)].sort()) {
    const declared = configuredSemaphoreLease(
      name,
      runtime.configs,
      repoRoot,
      TURN_SEMAPHORE_TIER,
    );
    if (declared !== undefined) requests.push(declared);
  }
  return requests;
}

export function turnLeaseNeeded(
  runtime: KernelRuntime,
  names: readonly string[],
): boolean {
  return turnLeaseRequests(runtime, names).length > 0;
}

/** Acquires the machine-wide lease for a turn's semaphores, if any. */
export async function acquireTurnLease(
  runtime: KernelRuntime,
  names: readonly string[],
  options: TurnLeaseOptions = {},
): Promise<Lease | undefined> {
  const requests = turnLeaseRequests(runtime, names);
  if (requests.length === 0) return undefined;
  const outerTokens = currentLeaseTokens();
  return acquireLease(
    {
      semaphores: requests,
      priority: resolveLeasePriority(options.priority),
      waitLimitMs: options.waitMs ?? TURN_LEASE_WAIT_MS,
    },
    {
      writeLeaseFile: options.writeLeaseFile ?? true,
      onLeaseLost: (error) =>
        logger.warn(`[factory] ${error.message}; continuing work`),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.waitsPath !== undefined
        ? { waitsPath: options.waitsPath }
        : {}),
      ...(options.heartbeatTtlMs !== undefined
        ? { heartbeatTtlMs: options.heartbeatTtlMs }
        : {}),
      ...(outerTokens.length > 0 ? { outerTokens: [...outerTokens] } : {}),
    },
  );
}

export async function tryAcquireTurnLease(
  runtime: KernelRuntime,
  names: readonly string[],
  options: TurnLeaseOptions = {},
): Promise<Lease | undefined> {
  const requests = turnLeaseRequests(runtime, names);
  if (requests.length === 0 || hasStopFile(runtime)) return undefined;
  const outerTokens = currentLeaseTokens();
  const lease = await tryAcquireLease(
    {
      semaphores: requests,
      priority: resolveLeasePriority(options.priority),
      waitLimitMs: options.waitMs ?? TURN_LEASE_WAIT_MS,
    },
    {
      writeLeaseFile: options.writeLeaseFile ?? true,
      onLeaseLost: (error) =>
        logger.warn(`[factory] ${error.message}; continuing work`),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.waitsPath !== undefined
        ? { waitsPath: options.waitsPath }
        : {}),
      ...(options.heartbeatTtlMs !== undefined
        ? { heartbeatTtlMs: options.heartbeatTtlMs }
        : {}),
      ...(outerTokens.length > 0 ? { outerTokens: [...outerTokens] } : {}),
    },
  );
  if (
    lease !== undefined &&
    (hasStopFile(runtime) || options.signal?.aborted)
  ) {
    lease.releaseSync();
    return undefined;
  }
  return lease;
}

export function scriptAdmissionFailure(
  error: unknown,
): TaskActionResult | undefined {
  if (error instanceof LeaseAbortedError) return { cancelled: true };
  if (error instanceof LeaseWaitTimeoutError)
    return { infra: { cause: "lease-wait", details: error.message } };
  if (error instanceof LeaseTierOrderError)
    return { infra: { cause: "crash", details: error.message } };
  return undefined;
}

export async function acquireScriptLease(
  runtime: KernelRuntime,
  options: TurnLeaseOptions = {},
): Promise<Lease | undefined> {
  const lease = await acquireTurnLease(
    runtime,
    scriptSemaphoreNames(runtime.configs),
    options,
  );
  if (options.signal?.aborted) {
    lease?.releaseSync();
    throw new LeaseAbortedError();
  }
  return lease;
}

export async function tryAcquireScriptLease(
  runtime: KernelRuntime,
  options: TurnLeaseOptions = {},
): Promise<Lease | undefined> {
  const lease = await tryAcquireTurnLease(
    runtime,
    scriptSemaphoreNames(runtime.configs),
    options,
  );
  if (options.signal?.aborted) {
    lease?.releaseSync();
    return undefined;
  }
  return lease;
}
