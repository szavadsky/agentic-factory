/** Lease owner and bound-command liveness checks and dead-lease pruning. */

import type { Database } from "bun:sqlite";
import { retryOnBusy, tableColumns } from "./lease-store-db.js";
import type {
  DeadLease,
  LeaseOsProbes,
  LeaseRow,
} from "./lease-store-types.js";

/** One recorded process identity together with the lease's boot, namespace and expiry. */
interface LeaseProcessRecord {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  pidNs?: string | null;
  expiresAt: number | null;
}

/** Reports known liveness; an unobservable foreign process is unknown. */
function isRecordedProcessAlive(
  record: LeaseProcessRecord,
  os: LeaseOsProbes,
): boolean | undefined {
  if (record.bootId !== null) {
    const currentBoot = os.bootId();
    if (currentBoot !== undefined && currentBoot !== record.bootId) {
      return false;
    }
  }
  const currentPidNs = os.pidNamespace?.();
  if (
    record.pidNs != null &&
    currentPidNs !== undefined &&
    currentPidNs !== record.pidNs
  ) {
    return os.isProcessAliveInNamespace?.(
      record.pidNs,
      record.pid,
      record.startTime ?? undefined,
      record.expiresAt === null,
    );
  }
  if (!os.isProcessAlive(record.pid)) return false;
  if (record.startTime === null) return true;
  const currentStart = os.processStartTime(record.pid);
  return currentStart === undefined
    ? os.isProcessAlive(record.pid)
    : currentStart === record.startTime;
}

/**
 * Reports lease liveness: its owner while alive, else a lifetime-bound command
 * whose recorded process still lives with the recorded start time.
 */
export function isLeaseAlive(
  owner: LeaseProcessRecord,
  os: LeaseOsProbes,
  commands: readonly { pid: number; startTime: string | null }[],
): boolean | undefined {
  const ownerAlive = isRecordedProcessAlive(owner, os);
  if (ownerAlive === true) return true;
  let alive = ownerAlive;
  for (const command of commands) {
    const commandAlive = isRecordedProcessAlive(
      {
        pid: command.pid,
        startTime: command.startTime,
        bootId: owner.bootId,
        pidNs: owner.pidNs,
        expiresAt: owner.expiresAt,
      },
      os,
    );
    if (commandAlive === true) return true;
    if (commandAlive === undefined) alive = undefined;
  }
  return alive;
}

/** Loads lifetime-bound child references of all leases, keyed by lease id. */
export function loadLifetimeChildren(
  db: Database,
): Map<number, { pid: number; startTime: string | null }[]> {
  const byLease = new Map<
    number,
    { pid: number; startTime: string | null }[]
  >();
  if (!tableColumns(db, "lease_children").has("extends_lifetime")) {
    return byLease;
  }
  const rows = db
    .query<
      { lease_id: number; child_pid: number; child_start_time: string | null },
      []
    >(`SELECT lease_id, child_pid, child_start_time
         FROM lease_children
        WHERE extends_lifetime = 1`)
    .all();
  for (const row of rows) {
    const list = byLease.get(row.lease_id) ?? [];
    list.push({ pid: row.child_pid, startTime: row.child_start_time });
    byLease.set(row.lease_id, list);
  }
  return byLease;
}

/** Probes without a write lock; the caller must compare the heartbeat at deletion. */
export function probeDeadLeaseIds(
  db: Database,
  os: LeaseOsProbes,
  now: number = Date.now(),
  expired?: Map<number, { heartbeatAt: number; since: number }>,
): DeadLease[] {
  const { rows, lifetimeChildren } = retryOnBusy(() => ({
    rows: db
      .query<
        Pick<
          LeaseRow,
          | "id"
          | "owner_pid"
          | "owner_start_time"
          | "owner_boot_id"
          | "pid_ns"
          | "heartbeat_at"
          | "expires_at"
        >,
        []
      >(`SELECT id, owner_pid, owner_start_time, owner_boot_id, pid_ns,
               heartbeat_at, expires_at FROM leases`)
      .all(),
    lifetimeChildren: loadLifetimeChildren(db),
  }));
  if (expired?.size) {
    const ids = new Set(rows.map((row) => row.id));
    for (const id of expired.keys()) {
      if (!ids.has(id)) expired.delete(id);
    }
  }
  const monotonicNow = performance.now();
  const dead: DeadLease[] = [];
  for (const row of rows) {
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
    if (alive === false) dead.push(row);
    if (expired === undefined) continue;
    const heartbeatAt = row.heartbeat_at;
    const expiresAt = row.expires_at;
    if (
      alive !== undefined ||
      heartbeatAt === null ||
      expiresAt === null ||
      now < expiresAt
    ) {
      expired.delete(row.id);
      continue;
    }
    // Start the local grace only after observing expiry, not across a suspend.
    const previous = expired.get(row.id);
    if (previous?.heartbeatAt !== heartbeatAt) {
      expired.set(row.id, { heartbeatAt, since: monotonicNow });
    } else if (monotonicNow - previous.since >= expiresAt - heartbeatAt) {
      dead.push(row);
    }
  }
  return dead;
}
