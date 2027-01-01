/**
 * Queue promotion, conflict computation and request validation for the
 * machine-wide SQLite lease store.
 */

import type { Database } from "bun:sqlite";
import {
  addReservedResources,
  blockedOnlyByUnsampledResources,
  hasResourceMinimum,
  minimumFromRow,
  overlapsResources,
  parseWaitingFor,
  sumReservedResources,
} from "./lease-resources.js";
import { loadAllRows } from "./lease-store-db.js";
import { isLeaseAlive, loadLifetimeChildren } from "./lease-store-owner.js";
import {
  applyBackpressureLimits,
  LeaseBackpressureTracker,
  loadBackpressureRules,
  semaphoreKey,
} from "./lease-store-backpressure.js";
import {
  dropWaitReservations,
  evaluateWaitReasons,
  reserveBlockedRequest,
  reserveDrainingRequest,
  reservedKeysFor,
} from "./lease-store-reservations.js";
import type {
  LeaseDeclarationEntry,
  LeaseOsProbes,
  LeaseResourceKind,
  LeaseResourceMinimum,
  LeaseRow,
  LeaseSemaphoreConflict,
  LeaseSnapshotEntry,
  LeaseStoreStatus,
  LeaseWaitReason,
  MachineResourceSnapshot,
  ReservationOwners,
  SemaphoreRow,
} from "./lease-store-types.js";

export {
  MACHINE_LEASE_SCOPE,
  validateAndNormalizeSemaphores,
} from "./lease-store-validate.js";

/** Default number of overlapping passes before a blocked waiter reserves its keys. */
export const DEFAULT_SKIP_LIMIT = 2;

/** Exit code reported when waiting for a lease times out (EX_TEMPFAIL). */
export const LEASE_WAIT_TIMEOUT_EXIT_CODE = 75;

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

function toSnapshotEntry(
  row: LeaseRow,
  sems: readonly SemaphoreRow[],
  now: number,
): LeaseSnapshotEntry {
  const minimum = minimumFromRow(row);
  const waitingFor =
    row.state === "waiting" ? parseWaitingFor(row.waiting_for) : undefined;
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
      tier: sem.tier,
      ...(sem.all_slots === 1 ? { allSlots: true } : {}),
    })),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(waitingFor !== undefined ? { waitingFor } : {}),
  };
}

/** Builds a status snapshot from the database, filtering out dead/reused rows. */
export function readStatusFromDb(
  db: Database,
  os: LeaseOsProbes,
  now: number,
): LeaseStoreStatus {
  const { leases, semaphoresByLease } = loadAllRows(db);
  const lifetimeChildren = loadLifetimeChildren(db);
  const live = leases.filter((row) => {
    const alive = isLeaseAlive(
      {
        pid: row.owner_pid,
        startTime: row.owner_start_time,
        bootId: row.owner_boot_id,
        pidNs: row.pid_ns,
        expiresAt: row.expires_at,
      },
      os,
      lifetimeChildren.get(row.id) ?? [],
    );
    // A reader cannot watch a heartbeat: it shows an expired foreign row as gone.
    return alive ?? (row.expires_at === null || now < row.expires_at);
  });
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
  grantedMin: LeaseResourceMinimum | undefined,
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
  bumpSkipStmt: ReturnType<Database["query"]>,
  skipLimit: number,
): void {
  if (grantedKeys.size === 0 && !hasResourceMinimum(grantedMin)) return;
  let oldest: LeaseRow | undefined;
  for (const other of waiting) {
    if (other.id === grantedRow.id || grantedIds.has(other.id)) continue;
    if (!arrivedBefore(other, grantedRow)) continue;
    // A starved row reserves what it needs already: the credit goes to the next.
    if (other.skip_count >= skipLimit) continue;
    const otherSems = semaphoresByLease.get(other.id) ?? [];
    if (
      overlaps(otherSems, grantedKeys) ||
      overlapsResources(minimumFromRow(other), grantedMin)
    ) {
      if (oldest === undefined || arrivedBefore(other, oldest)) oldest = other;
    }
  }
  if (oldest === undefined) return;
  oldest.skip_count += 1;
  bumpSkipStmt.run(oldest.id);
}

function partitionQueueState(
  leases: readonly LeaseRow[],
  semaphoresByLease: ReadonlyMap<number, readonly SemaphoreRow[]>,
): {
  heldCounts: Map<string, number>;
  heldAllSlots: Set<string>;
  waiting: LeaseRow[];
} {
  const heldCounts = new Map<string, number>();
  const heldAllSlots = new Set<string>();
  const waiting: LeaseRow[] = [];
  for (const row of leases) {
    if (row.state === "held") {
      for (const sem of semaphoresByLease.get(row.id) ?? []) {
        const key = semaphoreKey(sem.scope, sem.name);
        heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1);
        if (sem.all_slots === 1) heldAllSlots.add(key);
      }
    } else {
      waiting.push(row);
    }
  }
  return { heldCounts, heldAllSlots, waiting };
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

function persistWaitReasons(
  row: LeaseRow,
  reasons: readonly LeaseWaitReason[],
  stmt: ReturnType<Database["query"]>,
): void {
  const encoded = reasons.length > 0 ? JSON.stringify(reasons) : null;
  if (row.waiting_for === encoded) return;
  row.waiting_for = encoded;
  stmt.run(encoded, row.id);
}

function recordGrantedSemaphores(
  sems: readonly SemaphoreRow[],
  heldCounts: Map<string, number>,
  heldAllSlots: Set<string>,
): Set<string> {
  const grantedKeys = new Set<string>();
  for (const sem of sems) {
    const key = semaphoreKey(sem.scope, sem.name);
    grantedKeys.add(key);
    heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1);
    if (sem.all_slots === 1) heldAllSlots.add(key);
  }
  return grantedKeys;
}

function starvedWaiters(
  waiting: readonly LeaseRow[],
  skipLimit: number,
): LeaseRow[] {
  return waiting
    .filter((row) => row.skip_count >= skipLimit)
    .sort((a, b) => a.enqueued_at - b.enqueued_at || a.id - b.id);
}

function remainingByPriority(
  waiting: readonly LeaseRow[],
  grantedIds: ReadonlySet<number>,
): LeaseRow[] {
  return waiting
    .filter((row) => !grantedIds.has(row.id))
    .sort(
      (a, b) =>
        a.priority - b.priority || a.enqueued_at - b.enqueued_at || a.id - b.id,
    );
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
  resources?: MachineResourceSnapshot,
): LeaseSemaphoreConflict[] {
  const { leases, semaphoresByLease } = loadAllRows(db);
  const { effectiveMax, conflicts } = computeMaximaAndConflicts(
    leases,
    semaphoresByLease,
  );
  const { heldCounts, heldAllSlots, waiting } = partitionQueueState(
    leases,
    semaphoresByLease,
  );
  const reservedTotals = sumReservedResources(leases, now);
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
    "UPDATE leases SET state = 'held', granted_at = ?, waiting_for = NULL WHERE id = ?",
  );
  const bumpSkipStmt = db.query(
    "UPDATE leases SET skip_count = skip_count + 1 WHERE id = ?",
  );
  const waitReasonStmt = db.query(
    "UPDATE leases SET waiting_for = ? WHERE id = ?",
  );
  const reserved: ReservationOwners<string> = new Map();
  const drained: ReservationOwners<string> = new Map();
  const reservedResources: ReservationOwners<LeaseResourceKind> = new Map();

  const grant = (
    row: LeaseRow,
    sems: readonly SemaphoreRow[],
    minimum: LeaseResourceMinimum | undefined,
  ): void => {
    grantStmt.run(now, row.id);
    grantedIds.add(row.id);
    uncountedIds.add(row.id);
    if (row.id === newLeaseId) newLeasePending = false;
    dropWaitReservations(reserved, row.id);
    dropWaitReservations(drained, row.id);
    dropWaitReservations(reservedResources, row.id);
    const grantedKeys = recordGrantedSemaphores(sems, heldCounts, heldAllSlots);
    addReservedResources(reservedTotals, minimum);
    bumpSkippedWaiters(
      waiting,
      row,
      grantedIds,
      grantedKeys,
      minimum,
      semaphoresByLease,
      bumpSkipStmt,
      skipLimit,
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

  const tryRow = (row: LeaseRow, reserveOnBlock: boolean): void => {
    const sems = semaphoresByLease.get(row.id) ?? [];
    const minimum = minimumFromRow(row);
    const needsResources =
      hasResourceMinimum(minimum) && resources === undefined;
    const reasons = evaluateWaitReasons(
      sems,
      minimum,
      heldCounts,
      heldAllSlots,
      limits,
      reservedKeysFor(reserved, row.id),
      reservedKeysFor(drained, row.id),
      resources,
      reservedTotals,
      reservedKeysFor(reservedResources, row.id),
    );
    const blockedOnlyForSample = blockedOnlyByUnsampledResources(
      minimum,
      reasons,
      needsResources,
      resources,
    );
    if (reasons.length === 0 && !needsResources) {
      grant(row, sems, minimum);
      return;
    }
    if (reserveOnBlock) {
      reserveBlockedRequest(sems, reasons, reserved, reservedResources, row.id);
    } else {
      if (blockedOnlyForSample) {
        reserveBlockedRequest(sems, [], reserved, reservedResources, row.id);
      }
      reserveDrainingRequest(sems, drained, row.id);
    }
    if (!needsResources || reasons.length > 0) {
      persistWaitReasons(row, reasons, waitReasonStmt);
    }
    settleQueueing(row);
  };

  // Pass 1: starved waiters in arrival order.
  const starved = starvedWaiters(waiting, skipLimit);
  for (const row of starved) tryRow(row, true);

  // Pass 2: remaining waiters by priority, then arrival.
  const ordered = remainingByPriority(waiting, grantedIds);
  for (const row of ordered) tryRow(row, false);

  refreshLimits();
  return conflicts;
}
