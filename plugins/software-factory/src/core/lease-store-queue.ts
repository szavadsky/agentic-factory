/**
 * Queue promotion, conflict computation and request validation for the
 * machine-wide SQLite lease store.
 */

import type { Database } from "bun:sqlite";
import {
  isLeaseOwnerAlive,
  loadAllRows,
  loadBackpressureRules,
} from "./lease-store-db.js";
import {
  applyBackpressureLimits,
  LeaseBackpressureTracker,
  mergeLeaseBackpressure,
  normalizeLeaseBackpressure,
  semaphoreKey,
} from "./lease-store-backpressure.js";
import type {
  LeaseDeclarationEntry,
  LeaseOsProbes,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseRow,
  LeaseSemaphoreConflict,
  LeaseSnapshotEntry,
  LeaseStoreStatus,
  NormalizedSemaphore,
  SemaphoreRow,
} from "./lease-store-types.js";

/** Default scope key for machine-wide semaphores declared in local config. */
export const MACHINE_LEASE_SCOPE = "machine";

/** Default number of overlapping passes before a blocked waiter reserves its keys. */
export const DEFAULT_SKIP_LIMIT = 2;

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

/** Validates a `LeaseRequest` and deduplicates repeated `(scope, name)` entries. */
export function validateAndNormalizeSemaphores(
  request: LeaseRequest,
): NormalizedSemaphore[] {
  if (!Number.isFinite(request.priority)) {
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
    const scope = sem.scope ?? MACHINE_LEASE_SCOPE;
    const key = semaphoreKey(scope, sem.name);
    const backpressure = normalizeLeaseBackpressure(sem.name, sem.backpressure);
    const existing = byKey.get(key);
    byKey.set(key, {
      scope,
      name: sem.name,
      max: existing === undefined ? sem.max : Math.min(existing.max, sem.max),
      declaredIn:
        existing === undefined || sem.max < existing.max
          ? sem.declaredIn
          : existing.declaredIn,
      backpressure:
        existing === undefined
          ? backpressure
          : mergeLeaseBackpressure(
              sem.name,
              existing.backpressure,
              backpressure,
            ),
    });
  }
  return [...byKey.values()].sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name),
  );
}

/** Computes effective (minimum) maxima and cross-process declaration conflicts. */
export function computeMaximaAndConflicts(
  leases: readonly LeaseRow[],
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
): {
  effectiveMax: Map<string, number>;
  conflicts: LeaseSemaphoreConflict[];
} {
  const grouped = new Map<
    string,
    {
      scope: string;
      name: string;
      minMax: number;
      distinctMax: Set<number>;
      declarations: Map<string, LeaseDeclarationEntry>;
    }
  >();

  for (const lease of leases) {
    for (const sem of semaphoresByLease.get(lease.id) ?? []) {
      const key = semaphoreKey(sem.scope, sem.name);
      let entry = grouped.get(key);
      if (entry === undefined) {
        entry = {
          scope: sem.scope,
          name: sem.name,
          minMax: sem.max,
          distinctMax: new Set([sem.max]),
          declarations: new Map(),
        };
        grouped.set(key, entry);
      } else {
        if (sem.max < entry.minMax) entry.minMax = sem.max;
        entry.distinctMax.add(sem.max);
      }
      const declKey = `${sem.max}\0${sem.declared_in}`;
      if (!entry.declarations.has(declKey)) {
        entry.declarations.set(declKey, {
          max: sem.max,
          declaredIn: sem.declared_in,
        });
      }
    }
  }

  const effectiveMax = new Map<string, number>();
  const conflicts: LeaseSemaphoreConflict[] = [];
  for (const [key, entry] of grouped) {
    effectiveMax.set(key, entry.minMax);
    if (entry.distinctMax.size > 1) {
      const declarations = [...entry.declarations.values()].sort(
        (a, b) => a.max - b.max || a.declaredIn.localeCompare(b.declaredIn),
      );
      conflicts.push({
        scope: entry.scope,
        name: entry.name,
        effectiveMax: entry.minMax,
        declarations,
      });
    }
  }
  conflicts.sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name),
  );
  return { effectiveMax, conflicts };
}

function minimumFromRow(row: LeaseRow): LeaseResourceMinimum | undefined {
  const min: LeaseResourceMinimum = {};
  if (row.min_cores !== null) min.cores = row.min_cores;
  if (row.min_memory_mb !== null) min.memoryMb = row.min_memory_mb;
  if (row.min_cpu_percent !== null) min.cpuPercent = row.min_cpu_percent;
  return Object.keys(min).length > 0 ? min : undefined;
}

function toSnapshotEntry(
  row: LeaseRow,
  sems: readonly SemaphoreRow[],
  now: number,
): LeaseSnapshotEntry {
  const minimum = minimumFromRow(row);
  const waitMs =
    row.state === "held" && row.granted_at !== null
      ? Math.max(0, row.granted_at - row.enqueued_at)
      : Math.max(0, now - row.enqueued_at);
  return {
    id: row.id,
    ownerPid: row.owner_pid,
    ...(row.owner_start_time !== null
      ? { ownerStartTime: row.owner_start_time }
      : {}),
    ...(row.owner_boot_id !== null ? { ownerBootId: row.owner_boot_id } : {}),
    priority: row.priority,
    enqueuedAt: row.enqueued_at,
    ...(row.granted_at !== null ? { grantedAt: row.granted_at } : {}),
    waitMs,
    ...(row.state === "held" && row.granted_at !== null
      ? { runMs: Math.max(0, now - row.granted_at) }
      : {}),
    semaphores: sems.map((sem) => ({
      scope: sem.scope,
      name: sem.name,
      max: sem.max,
      declaredIn: sem.declared_in,
    })),
    ...(minimum !== undefined ? { minimum } : {}),
  };
}

/** Builds a status snapshot from the database, filtering out dead/reused rows. */
export function readStatusFromDb(
  db: Database,
  os: LeaseOsProbes,
  now: number,
): LeaseStoreStatus {
  const { leases, semaphoresByLease } = loadAllRows(db);
  const live = leases.filter((row) =>
    isLeaseOwnerAlive(
      {
        pid: row.owner_pid,
        startTime: row.owner_start_time,
        bootId: row.owner_boot_id,
      },
      os,
    ),
  );
  const { conflicts } = computeMaximaAndConflicts(live, semaphoresByLease);
  const holds: LeaseSnapshotEntry[] = [];
  const waiting: LeaseSnapshotEntry[] = [];
  for (const row of live) {
    const entry = toSnapshotEntry(
      row,
      semaphoresByLease.get(row.id) ?? [],
      now,
    );
    if (row.state === "held") holds.push(entry);
    else waiting.push(entry);
  }
  waiting.sort(
    (a, b) =>
      a.priority - b.priority || a.enqueuedAt - b.enqueuedAt || a.id - b.id,
  );
  return { holds, waiting, conflicts };
}

function canFit(
  sems: readonly SemaphoreRow[],
  heldCounts: ReadonlyMap<string, number>,
  effectiveMax: ReadonlyMap<string, number>,
  reserved: ReadonlySet<string>,
): boolean {
  for (const sem of sems) {
    const key = semaphoreKey(sem.scope, sem.name);
    if (reserved.has(key)) return false;
    const held = heldCounts.get(key) ?? 0;
    const max = effectiveMax.get(key) ?? sem.max;
    if (held >= max) return false;
  }
  return true;
}

function arrivedBefore(a: LeaseRow, b: LeaseRow): boolean {
  return (
    a.enqueued_at < b.enqueued_at ||
    (a.enqueued_at === b.enqueued_at && a.id < b.id)
  );
}

function overlaps(
  a: readonly SemaphoreRow[],
  bKeys: ReadonlySet<string>,
): boolean {
  return a.some((sem) => bKeys.has(semaphoreKey(sem.scope, sem.name)));
}

function bumpSkippedWaiters(
  waiting: readonly LeaseRow[],
  grantedRow: LeaseRow,
  grantedIds: ReadonlySet<number>,
  grantedKeys: ReadonlySet<string>,
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
  bumpSkipStmt: ReturnType<Database["query"]>,
): void {
  if (grantedKeys.size === 0) return;
  for (const other of waiting) {
    if (other.id === grantedRow.id || grantedIds.has(other.id)) continue;
    if (!arrivedBefore(other, grantedRow)) continue;
    const otherSems = semaphoresByLease.get(other.id) ?? [];
    if (overlaps(otherSems, grantedKeys)) {
      other.skip_count += 1;
      bumpSkipStmt.run(other.id);
    }
  }
}

function partitionQueueState(
  leases: readonly LeaseRow[],
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
): { heldCounts: Map<string, number>; waiting: LeaseRow[] } {
  const heldCounts = new Map<string, number>();
  const waiting: LeaseRow[] = [];
  for (const row of leases) {
    if (row.state === "held") {
      for (const sem of semaphoresByLease.get(row.id) ?? []) {
        const key = semaphoreKey(sem.scope, sem.name);
        heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1);
      }
    } else {
      waiting.push(row);
    }
  }
  return { heldCounts, waiting };
}

function countQueuedWaiters(
  waiting: readonly LeaseRow[],
  grantedIds: ReadonlySet<number>,
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of waiting) {
    if (grantedIds.has(row.id)) continue;
    for (const sem of semaphoresByLease.get(row.id) ?? []) {
      const key = semaphoreKey(sem.scope, sem.name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Promotes waiting requests atomically inside an open transaction.
 *
 * Pass 1 serves starved requests (`skip_count >= skipLimit`) in arrival
 * order; any that still cannot fit reserve their keys so smaller or higher
 * priority overlapping requests cannot keep passing them forever.
 * Pass 2 serves remaining requests in kernel priority order, then arrival.
 * Disjoint requests always proceed.
 *
 * `newLeaseId` is the lease row inserted by the current acquire; it is
 * excluded from queued counts while earlier waiters are granted and until its
 * own grant decision, then counts if it remains waiting.
 */
export function tryGrantQueue(
  db: Database,
  now: number,
  skipLimit: number = DEFAULT_SKIP_LIMIT,
  newLeaseId?: number,
): LeaseSemaphoreConflict[] {
  const { leases, semaphoresByLease } = loadAllRows(db);
  const { effectiveMax, conflicts } = computeMaximaAndConflicts(
    leases,
    semaphoresByLease,
  );
  const { heldCounts, waiting } = partitionQueueState(
    leases,
    semaphoresByLease,
  );
  const tracker = new LeaseBackpressureTracker(
    db,
    leases,
    loadBackpressureRules(db),
  );
  const grantedIds = new Set<number>();
  const uncountedIds =
    newLeaseId === undefined ? new Set<number>() : new Set([newLeaseId]);
  let newLeasePending = newLeaseId !== undefined;
  const refreshLimits = () =>
    applyBackpressureLimits(
      effectiveMax,
      tracker.refresh(
        countQueuedWaiters(waiting, uncountedIds, semaphoresByLease),
      ),
    );
  let limits = refreshLimits();
  if (waiting.length === 0) return conflicts;

  const grantStmt = db.query(
    "UPDATE leases SET state = 'held', granted_at = ? WHERE id = ?",
  );
  const bumpSkipStmt = db.query(
    "UPDATE leases SET skip_count = skip_count + 1 WHERE id = ?",
  );
  const reserved = new Set<string>();

  const grant = (row: LeaseRow, sems: readonly SemaphoreRow[]): void => {
    grantStmt.run(now, row.id);
    grantedIds.add(row.id);
    uncountedIds.add(row.id);
    if (row.id === newLeaseId) newLeasePending = false;
    const grantedKeys = new Set<string>();
    for (const sem of sems) {
      const key = semaphoreKey(sem.scope, sem.name);
      grantedKeys.add(key);
      heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1);
    }
    bumpSkippedWaiters(
      waiting,
      row,
      grantedIds,
      grantedKeys,
      semaphoresByLease,
      bumpSkipStmt,
    );
    limits = refreshLimits();
  };

  const settleQueueing = (row: LeaseRow): void => {
    if (newLeasePending && row.id === newLeaseId) {
      newLeasePending = false;
      uncountedIds.delete(row.id);
      limits = refreshLimits();
    }
  };

  // Pass 1: starved waiters in arrival order.
  const starved = waiting
    .filter((row) => row.skip_count >= skipLimit)
    .sort((a, b) => a.enqueued_at - b.enqueued_at || a.id - b.id);
  for (const row of starved) {
    const sems = semaphoresByLease.get(row.id) ?? [];
    if (canFit(sems, heldCounts, limits, reserved)) {
      grant(row, sems);
    } else {
      for (const sem of sems) reserved.add(semaphoreKey(sem.scope, sem.name));
      settleQueueing(row);
    }
  }

  // Pass 2: remaining waiters by priority, then arrival.
  const ordered = waiting
    .filter((row) => !grantedIds.has(row.id))
    .sort(
      (a, b) =>
        a.priority - b.priority || a.enqueued_at - b.enqueued_at || a.id - b.id,
    );
  for (const row of ordered) {
    const sems = semaphoresByLease.get(row.id) ?? [];
    if (canFit(sems, heldCounts, limits, reserved)) {
      grant(row, sems);
    } else {
      settleQueueing(row);
    }
  }

  refreshLimits();
  return conflicts;
}
