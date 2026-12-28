/** Lease owner liveness checks and dead-lease pruning. */

import type { Database } from "bun:sqlite";
import { retryOnBusy } from "./lease-store-db.js";
import type { LeaseOsProbes, LeaseRow } from "./lease-store-types.js";

function isCrossNamespaceOwnerAlive(
  owner: {
    pid: number;
    startTime: string | null;
    pidNs: string;
    expiresAt?: number | null;
  },
  os: LeaseOsProbes,
  now: number,
): boolean {
  const expiresAt = owner.expiresAt ?? null;
  const hasExpiry = expiresAt !== null;
  const nsAlive = os.isProcessAliveInNamespace?.(
    owner.pidNs,
    owner.pid,
    owner.startTime ?? undefined,
  );
  if (nsAlive !== undefined) return nsAlive;
  if (os.isInitialPidNamespace?.() === true) return false;
  if (expiresAt !== null && now < expiresAt) return true;
  return !hasExpiry;
}

/**
 * Whether a stored lease owner is still the same live process.
 *
 * Dead when: boot id changed, `isProcessAlive` returns false (same PID
 * namespace), readable `processStartTime` differs (PID reuse), or for a
 * foreign PID namespace when namespace-aware probing proves reuse or the
 * store's heartbeat expiry has elapsed with no visible live process.
 */
export function isLeaseOwnerAlive(
  owner: {
    pid: number;
    startTime: string | null;
    bootId: string | null;
    pidNs?: string | null;
    heartbeatAt?: number | null;
    expiresAt?: number | null;
  },
  os: LeaseOsProbes,
  now: number = Date.now(),
): boolean {
  if (owner.bootId !== null) {
    const currentBoot = os.bootId();
    if (currentBoot !== undefined && currentBoot !== owner.bootId) return false;
  }
  const currentPidNs = os.pidNamespace?.();
  if (
    owner.pidNs !== undefined &&
    owner.pidNs !== null &&
    currentPidNs !== undefined &&
    currentPidNs !== owner.pidNs
  ) {
    return isCrossNamespaceOwnerAlive(
      {
        pid: owner.pid,
        startTime: owner.startTime,
        pidNs: owner.pidNs,
        expiresAt: owner.expiresAt,
      },
      os,
      now,
    );
  }
  if (!os.isProcessAlive(owner.pid)) return false;
  if (owner.startTime !== null) {
    const currentStart = os.processStartTime(owner.pid);
    if (currentStart === undefined) {
      return os.isProcessAlive(owner.pid);
    }
    if (currentStart !== owner.startTime) return false;
  }
  return true;
}

/** Collects ids of held and waiting leases whose owner is dead, reused, or expired across namespaces, without writing. */
export function probeDeadLeaseIds(
  db: Database,
  os: LeaseOsProbes,
  now: number = Date.now(),
): number[] {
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
      >(
        `SELECT id, owner_pid, owner_start_time, owner_boot_id, pid_ns,
                heartbeat_at, expires_at
           FROM leases`,
      )
      .all(),
  );
  const deadIds: number[] = [];
  for (const row of rows) {
    const alive = isLeaseOwnerAlive(
      {
        pid: row.owner_pid,
        startTime: row.owner_start_time,
        bootId: row.owner_boot_id,
        pidNs: row.pid_ns,
        heartbeatAt: row.heartbeat_at,
        expiresAt: row.expires_at,
      },
      os,
      now,
    );
    if (!alive) deadIds.push(row.id);
  }
  return deadIds;
}
