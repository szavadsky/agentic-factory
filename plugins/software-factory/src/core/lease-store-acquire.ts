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
import { LeaseTierOrderError } from "./lease-store-errors.js";
import { findCoveringLeases } from "./lease-store-nested.js";
import { tryGrantQueue } from "./lease-store-queue.js";
import {
  type DeadLease,
  type JoinableLease,
  type LeaseOsProbes,
  type LeaseRequest,
  type LeaseResourceMinimum,
  type LeaseSemaphoreConflict,
  type MachineResourceSnapshot,
  type NormalizedSemaphore,
  type ReservedResources,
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

function sameSemaphores(
  rows: readonly {
    scope: string;
    name: string;
    max: number;
    declared_in: string;
    all_slots: number;
    tier: number;
  }[],
  semaphores: readonly NormalizedSemaphore[],
): boolean {
  if (rows.length !== semaphores.length) return false;
  const byKey = new Map(rows.map((row) => [`${row.scope}\0${row.name}`, row]));
  for (const sem of semaphores) {
    const row = byKey.get(`${sem.scope}\0${sem.name}`);
    if (
      row === undefined ||
      row.max !== sem.max ||
      row.declared_in !== sem.declaredIn ||
      row.tier !== sem.tier ||
      (sem.allSlots && row.all_slots !== 1)
    ) {
      return false;
    }
  }
  return true;
}

function minimumCovers(
  row: {
    min_cores: number | null;
    min_memory_mb: number | null;
    min_cpu_percent: number | null;
  },
  minimum: LeaseResourceMinimum | undefined,
): boolean {
  if (minimum === undefined) return true;
  return (
    (row.min_cores ?? 0) >= (minimum.cores ?? 0) &&
    (row.min_memory_mb ?? 0) >= (minimum.memoryMb ?? 0) &&
    (row.min_cpu_percent ?? 0) >= (minimum.cpuPercent ?? 0)
  );
}

function findJoinableLease(
  db: Database,
  input: {
    ownerPid: number;
    ownerStartTime: string | undefined;
    ownerBootId: string | undefined;
    ownerPidNs: string | undefined;
    semaphores: readonly NormalizedSemaphore[];
    minimum: LeaseResourceMinimum | undefined;
  },
): JoinableLease | undefined {
  const rows = db
    .query<
      {
        id: number;
        token: string;
        state: "waiting" | "held";
        enqueued_at: number;
        granted_at: number | null;
        min_cores: number | null;
        min_memory_mb: number | null;
        min_cpu_percent: number | null;
      },
      [number, string | null, string | null, string | null]
    >(
      `SELECT id, token, state, enqueued_at, granted_at,
              min_cores, min_memory_mb, min_cpu_percent
         FROM leases
        WHERE owner_pid = ? AND owner_start_time IS ? AND owner_boot_id IS ?
          AND pid_ns IS ? AND token IS NOT NULL
        ORDER BY id ASC`,
    )
    .all(
      input.ownerPid,
      input.ownerStartTime ?? null,
      input.ownerBootId ?? null,
      input.ownerPidNs ?? null,
    );
  const semStmt = db.query<
    {
      scope: string;
      name: string;
      max: number;
      declared_in: string;
      all_slots: number;
      tier: number;
    },
    [number]
  >(
    "SELECT scope, name, max, declared_in, all_slots, tier FROM lease_semaphores WHERE lease_id = ?",
  );
  for (const row of rows) {
    if (!sameSemaphores(semStmt.all(row.id), input.semaphores)) continue;
    if (!minimumCovers(row, input.minimum)) continue;
    return {
      id: row.id,
      token: row.token,
      state: row.state,
      enqueuedAt: row.enqueued_at,
      grantedAt: row.granted_at,
    };
  }
  return undefined;
}

/** Plans an acquire inside its transaction: passthrough when fully covered, else insert and try to grant. */
export function planInitialLease(
  tx: Database,
  input: {
    request: LeaseRequest & { priority: number };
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
    deadLeaseIds: readonly DeadLease[];
    initialResources: MachineResourceSnapshot | undefined;
    joinOwner?: boolean;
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
    deadLeaseIds,
    initialResources,
    joinOwner,
    heartbeatTtlMs,
  } = input;

  deleteLeaseRows(tx, deadLeaseIds);
  const covering = findCoveringLeases(tx, {
    outerTokens,
    startPid: ownerPid,
    currentPidNs: ownerPidNs,
    os,
  });
  const isCovered = (sem: NormalizedSemaphore): boolean => {
    const key = semaphoreKey(sem.scope, sem.name);
    return covering.coveredKeys.has(key);
  };
  const covered = semaphores.filter(isCovered);
  const missing = semaphores.filter((sem) => !isCovered(sem));
  const maxHeldTier = covering.maxHeldTier;
  if (maxHeldTier != null) {
    const bad = missing.find((sem) => sem.tier <= maxHeldTier);
    if (bad !== undefined) {
      throw new LeaseTierOrderError(bad.name, bad.scope, bad.tier, maxHeldTier);
    }
  }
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
      joined: undefined,
      covering,
      covered,
      missing,
      minimum: effectiveMinimum,
    };
  }
  if (joinOwner === true) {
    const joined = findJoinableLease(tx, {
      ownerPid,
      ownerStartTime,
      ownerBootId,
      ownerPidNs,
      semaphores: missing,
      minimum: effectiveMinimum,
    });
    if (joined !== undefined) {
      return {
        ownRow: false as const,
        joined,
        covering,
        covered,
        missing,
        minimum: effectiveMinimum,
      };
    }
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
