/** Resolves one repo gate's lease request from config. */

import { hasResourceMinimum } from "../core/lease-resources.js";
import type { LeaseSemaphoreRequest } from "../core/lease-store-types.js";
import type { GateLeaseRequest } from "./gate-lease-request-types.js";
import type { SemaphoreLimits } from "./gates-types.js";
import { configuredSemaphoreLease } from "./semaphore-leases.js";
import { semaphoresFor } from "./semaphores.js";
import type { LeaseConfig } from "./config/types.js";
import type { ConfigBundle } from "./types.js";

export type { GateLeaseRequest } from "./gate-lease-request-types.js";

/**
 * Resolves one repo gate's semaphores with their configured max and scope,
 * plus its resource minimum. Undefined when the repo config has no such gate.
 */
export function gateLeaseRequest(
  configs: LeaseConfig,
  repoRoot: string,
  gateId: string,
): GateLeaseRequest | undefined {
  const gate = configs.repo?.gates?.find(
    (candidate) => candidate.id === gateId,
  );
  if (gate === undefined) return undefined;
  const semaphores: LeaseSemaphoreRequest[] = [];
  for (const name of [...new Set(gate.semaphores ?? [])].sort()) {
    const resolved = configuredSemaphoreLease(name, configs, repoRoot);
    if (resolved !== undefined) semaphores.push(resolved);
  }
  return {
    semaphores,
    ...(hasResourceMinimum(gate.minimum) ? { minimum: gate.minimum } : {}),
    ...(gate.waitSec !== undefined ? { waitMs: gate.waitSec * 1000 } : {}),
  };
}

/** The gates' semaphore maxima read once: a config reload retunes the live pool in place. */
export function gateLimitSnapshot(
  configs: ConfigBundle,
  gates: readonly { semaphores?: readonly string[] }[],
): SemaphoreLimits {
  const pool = semaphoresFor(configs);
  const maxima = new Map(
    gates
      .flatMap((gate) => gate.semaphores ?? [])
      .map((name) => [name, pool.limit(name)]),
  );
  return { limit: (name) => maxima.get(name) };
}
