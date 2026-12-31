/** Request validation and semaphore deduplication for the machine-wide lease store. */

import {
  mergeLeaseBackpressure,
  normalizeLeaseBackpressure,
  semaphoreKey,
} from "./lease-store-backpressure.js";
import { TURN_SEMAPHORE_TIER } from "./semaphores-types.js";
import type {
  LeaseRequest,
  LeaseResourceMinimum,
  NormalizedSemaphore,
} from "./lease-store-types.js";

/** Default scope key for machine-wide semaphores declared in local config. */
export const MACHINE_LEASE_SCOPE = "machine";

function validateMinimum(minimum: LeaseResourceMinimum | undefined): void {
  if (minimum === undefined) return;
  if (
    minimum.cores !== undefined &&
    (!Number.isFinite(minimum.cores) || minimum.cores < 0)
  ) {
    throw new Error(
      `lease minimum.cores must be non-negative finite, got ${minimum.cores}`,
    );
  }
  if (
    minimum.memoryMb !== undefined &&
    (!Number.isFinite(minimum.memoryMb) || minimum.memoryMb < 0)
  ) {
    throw new Error(
      `lease minimum.memoryMb must be non-negative finite, got ${minimum.memoryMb}`,
    );
  }
  if (
    minimum.cpuPercent !== undefined &&
    (!Number.isFinite(minimum.cpuPercent) ||
      minimum.cpuPercent < 0 ||
      minimum.cpuPercent > 100)
  ) {
    throw new Error(
      `lease minimum.cpuPercent must be between 0 and 100, got ${minimum.cpuPercent}`,
    );
  }
}

function mergeSemaphoreEntry(
  existing: NormalizedSemaphore | undefined,
  sem: LeaseRequest["semaphores"][number],
  scope: string,
): NormalizedSemaphore {
  const tier = sem.tier ?? TURN_SEMAPHORE_TIER;
  if (existing !== undefined && existing.tier !== tier) {
    throw new Error(
      `lease semaphore "${sem.name}" in scope "${scope}" has conflicting tiers (requested at different tiers: ${existing.tier} vs ${tier})`,
    );
  }
  const backpressure = normalizeLeaseBackpressure(sem.name, sem.backpressure);
  if (existing === undefined) {
    return {
      scope,
      name: sem.name,
      tier,
      max: sem.max,
      declaredIn: sem.declaredIn,
      backpressure,
      allSlots: sem.allSlots === true,
    };
  }
  return {
    scope,
    name: sem.name,
    tier,
    max: Math.min(existing.max, sem.max),
    declaredIn: sem.max < existing.max ? sem.declaredIn : existing.declaredIn,
    backpressure: mergeLeaseBackpressure(
      sem.name,
      existing.backpressure,
      backpressure,
    ),
    allSlots: existing.allSlots || sem.allSlots === true,
  };
}

/** Validates a `LeaseRequest` and deduplicates repeated `(scope, name)` entries. */
export function validateAndNormalizeSemaphores(
  request: LeaseRequest,
): NormalizedSemaphore[] {
  if (request.priority !== undefined && !Number.isFinite(request.priority)) {
    throw new Error(`lease priority must be finite, got ${request.priority}`);
  }
  if (!Number.isFinite(request.waitLimitMs) || request.waitLimitMs < 0) {
    throw new Error(
      `lease waitLimitMs must be a non-negative finite number, got ${request.waitLimitMs}`,
    );
  }
  validateMinimum(request.minimum);
  const byKey = new Map<string, NormalizedSemaphore>();
  for (const sem of request.semaphores) {
    if (sem.name === "") {
      throw new Error("a lease semaphore needs a non-empty name");
    }
    if (!Number.isInteger(sem.max) || sem.max < 1) {
      throw new Error(
        `lease semaphore "${sem.name}" needs a positive integer max, got ${sem.max}`,
      );
    }
    if (sem.declaredIn === "") {
      throw new Error(
        `lease semaphore "${sem.name}" needs a non-empty declaredIn path`,
      );
    }
    if (
      sem.tier !== undefined &&
      (!Number.isInteger(sem.tier) || sem.tier < 0)
    ) {
      throw new Error(
        `lease semaphore "${sem.name}" needs a non-negative integer tier, got ${sem.tier}`,
      );
    }
    const scope = sem.scope ?? MACHINE_LEASE_SCOPE;
    const key = semaphoreKey(scope, sem.name);
    byKey.set(key, mergeSemaphoreEntry(byKey.get(key), sem, scope));
  }
  return [...byKey.values()].sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name),
  );
}
