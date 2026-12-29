/** Lease owner liveness checks and dead-lease pruning. */

import type { Database } from "bun:sqlite";
import { heartbeatIntervalMs } from "./lease-heartbeat.js";
import { retryOnBusy } from "./lease-store-db.js";
import type {
  DeadLease,
  LeaseOsProbes,
  LeaseRow,
} from "./lease-store-types.js";

/** Reports known liveness; an unobservable foreign owner is unknown. */
export function isLeaseOwnerAlive(
  owner: {
    pid: number;
    startTime: string | null;
    bootId: string | null;
    pidNs?: string | null;
    expiresAt: number | null;
  },
  os: LeaseOsProbes,
): boolean | undefined {
  if (owner.bootId !== null) {
    const currentBoot = os.bootId();
    if (currentBoot !== undefined && currentBoot !== owner.bootId) return false;
  }
  const currentPidNs = os.pidNamespace?.();
  if (
    owner.pidNs != null &&
    currentPidNs !== undefined &&
    currentPidNs !== owner.pidNs
  ) {
    return os.isProcessAliveInNamespace?.(
      owner.pidNs,
      owner.pid,
      owner.startTime ?? undefined,
      owner.expiresAt === null,
    );
  }
  if (!os.isProcessAlive(owner.pid)) return false;
  if (owner.startTime === null) return true;
  const currentStart = os.processStartTime(owner.pid);
  return currentStart === undefined
    ? os.isProcessAlive(owner.pid)
    : currentStart === owner.startTime;
}

/** Probes without a write lock; the caller must compare the heartbeat at deletion. */
export function probeDeadLeaseIds(
  db: Database,
  os: LeaseOsProbes,
  now: number = Date.now(),
  expired?: Map<number, { heartbeatAt: number; since: number }>,
): DeadLease[] {
  const rows = retryOnBusy(() =>
    db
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
  );
  if (expired?.size) {
    const ids = new Set(rows.map((row) => row.id));
    for (const id of expired.keys()) {
      if (!ids.has(id)) expired.delete(id);
    }
  }
  const monotonicNow = performance.now();
  const dead: DeadLease[] = [];
  for (const row of rows) {
    const alive = isLeaseOwnerAlive(
      {
        pid: row.owner_pid,
        startTime: row.owner_start_time,
        bootId: row.owner_boot_id,
        pidNs: row.pid_ns,
        expiresAt: row.expires_at,
      },
      os,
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
    } else if (
      monotonicNow - previous.since >=
      heartbeatIntervalMs(expiresAt - heartbeatAt)
    ) {
      dead.push(row);
    }
  }
  return dead;
}
