/** Initial lease-acquisition planning: ancestor coverage, resource minimums, and queue insertion. */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { hasResourceMinimum } from "./lease-resources.js";
import { semaphoreKey } from "./lease-store-backpressure.js";
import {
  deleteLeaseRows,
  insertWaitingLease,
  readLeaseRowState,
} from "./lease-store-db.js";
import { findCoveringLeases } from "./lease-store-nested.js";
import { tryGrantQueue } from "./lease-store-queue.js";
import type {
  DeadLeaseSnapshot,
  LeaseOsProbes,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  MachineResourceSnapshot,
  NormalizedSemaphore,
  ReservedResources,
} from "./lease-store-types.js";

export function relevantConflicts(
  conflicts: readonly LeaseSemaphoreConflict[],
  semaphores: readonly NormalizedSemaphore[],
): LeaseSemaphoreConflict[] {
  const keys = new Set(semaphores.map((s) => `${s.scope}\0${s.name}`));
  return conflicts.filter((c) => keys.has(`${c.scope}\0${c.name}`));
}

/** Subtracts capacities reserved by covering leases from a requested resource minimum. */
function remainingResourceMinimum(
  requested: LeaseResourceMinimum | undefined,
  covering: ReservedResources,
): LeaseResourceMinimum | undefined {
  if (requested === undefined) return undefined;
  const remaining: LeaseResourceMinimum = {};
  for (const dimension of ["cores", "memoryMb", "cpuPercent"] as const) {
    const minimum = requested[dimension];
    if (minimum === undefined || minimum <= 0) continue;
    const left = Math.round((minimum - covering[dimension]) * 1e6) / 1e6;
    if (left > 0) remaining[dimension] = left;
  }
  return hasResourceMinimum(remaining) ? remaining : undefined;
}

/** Plans an acquire inside its transaction: passthrough when fully covered, else insert and try to grant. */
export function planInitialLease(
  tx: Database,
  input: {
    request: LeaseRequest;
    semaphores: readonly NormalizedSemaphore[];
    ownerPid: number;
    ownerStartTime: string | undefined;
    ownerBootId: string | undefined;
    ownerPidNs: string | undefined;
    inheritable: boolean;
    outerTokens: readonly string[];
    enqueuedAt: number;
    skipLimit: number;
    os: LeaseOsProbes;
    deadLeases: readonly DeadLeaseSnapshot[];
    initialResources: MachineResourceSnapshot | undefined;
    heartbeatTtlMs?: number | undefined;
  },
) {
  const {
    request,
    semaphores,
    ownerPid,
    ownerStartTime,
    ownerBootId,
    ownerPidNs,
    inheritable,
    outerTokens,
    enqueuedAt,
    skipLimit,
    os,
    deadLeases,
    initialResources,
    heartbeatTtlMs,
  } = input;

  deleteLeaseRows(tx, deadLeases);
  const covering = findCoveringLeases(tx, {
    outerTokens,
    startPid: ownerPid,
    currentPidNs: ownerPidNs,
    os,
  });
  const isCovered = (sem: NormalizedSemaphore): boolean => {
    const key = semaphoreKey(sem.scope, sem.name);
    return sem.allSlots
      ? covering.coveredAllSlotsKeys.has(key)
      : covering.coveredKeys.has(key);
  };
  const covered = semaphores.filter(isCovered);
  const missing = semaphores.filter((sem) => !isCovered(sem));
  const effectiveMinimum = remainingResourceMinimum(
    request.minimum,
    covering.coveringReserved,
  );
  if (
    missing.length === 0 &&
    covered.length > 0 &&
    !hasResourceMinimum(effectiveMinimum)
  ) {
    return {
      ownRow: false as const,
      covering,
      covered,
      missing,
      minimum: effectiveMinimum,
    };
  }
  const token = randomUUID();
  const id = insertWaitingLease(tx, {
    token,
    pidNs: ownerPidNs,
    inheritable,
    ownerPid,
    ownerStartTime,
    ownerBootId,
    priority: request.priority,
    enqueuedAt,
    waitLimitMs: request.waitLimitMs,
    minimum: effectiveMinimum,
    semaphores: missing,
    coveringLeaseIds: covering.coveringLeaseIds,
    ...(heartbeatTtlMs !== undefined
      ? { heartbeatAt: enqueuedAt, expiresAt: enqueuedAt + heartbeatTtlMs }
      : {}),
  });
  const conflicts = relevantConflicts(
    tryGrantQueue(tx, enqueuedAt, skipLimit, id, initialResources),
    missing,
  );
  const state = readLeaseRowState(tx, id);
  return {
    ownRow: true as const,
    id,
    token,
    state,
    conflicts,
    covering,
    covered,
    missing,
    minimum: effectiveMinimum,
  };
}
