/** Lease handle construction, finalization, child binding and file-backed publication. */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger.js";
import {
  deleteLeaseRow,
  deleteLeaseRows,
  insertLeaseChild,
  openLeaseDatabase,
  retryOnBusy,
  withImmediateTransaction,
} from "./lease-store-db.js";
import {
  createTempLeaseFilePath,
  leaseEnvFor,
  mergeLeaseTokens,
  removeLeaseFile,
  writeLeaseFile,
} from "./lease-store-nested.js";
import { probeDeadLeaseIds } from "./lease-store-owner.js";
import { tryGrantQueue } from "./lease-store-queue.js";
import type {
  AcquireLeaseOptions,
  Lease,
  LeaseOsProbes,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  NormalizedSemaphore,
} from "./lease-store-types.js";

/** Default cross-namespace heartbeat expiry window (ms). */
export const DEFAULT_HEARTBEAT_TTL_MS = 30_000;

/** Validates and resolves the heartbeat TTL (`undefined` disables heartbeat). */
export function resolveHeartbeatTtlMs(
  option: AcquireLeaseOptions["heartbeatTtlMs"],
): number | undefined {
  if (option === false) return undefined;
  const ttlMs = option ?? DEFAULT_HEARTBEAT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(
      `lease heartbeatTtlMs must be a positive finite number or false, got ${ttlMs}`,
    );
  }
  return ttlMs;
}

/** Renewal cadence for a given heartbeat TTL (ms). */
export function heartbeatIntervalMs(ttlMs: number): number {
  return Math.max(10, Math.min(10_000, Math.floor(ttlMs / 3)));
}

function isMissingDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ENOENT" ||
    code === "SQLITE_CANTOPEN" ||
    /unable to open database file/i.test(err.message)
  );
}

/** Updates a lease row's heartbeat and expiry timestamps; returns whether the row still exists. */
export function updateLeaseHeartbeat(
  db: Database,
  leaseId: number,
  token: string,
  heartbeatAt: number,
  expiresAt: number,
): boolean {
  const result = db
    .query(
      `UPDATE leases
          SET heartbeat_at = ?, expires_at = ?
        WHERE id = ? AND token = ?`,
    )
    .run(heartbeatAt, expiresAt, leaseId, token);
  return result.changes > 0;
}

function touchLeaseHeartbeat(
  dbPath: string,
  id: number,
  token: string,
  now: number,
  ttlMs: number,
): boolean {
  if (!fs.existsSync(dbPath)) return false;
  let db: Database;
  try {
    db = new Database(dbPath, { create: false });
  } catch (err) {
    if (isMissingDbError(err)) return false;
    throw err;
  }
  try {
    return retryOnBusy(() => {
      db.exec("PRAGMA busy_timeout = 5000;");
      return updateLeaseHeartbeat(db, id, token, now, now + ttlMs);
    });
  } finally {
    db.close();
  }
}

function startLeaseHeartbeat(input: {
  dbPath: string;
  id: number;
  token: string;
  now: () => number;
  ttlMs: number;
  isReleased: () => boolean;
}): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || input.isReleased()) {
      stop();
      return;
    }
    try {
      const alive = touchLeaseHeartbeat(
        input.dbPath,
        input.id,
        input.token,
        input.now(),
        input.ttlMs,
      );
      if (!alive) stop();
    } catch (err) {
      logger.warn(
        `[lease] heartbeat failed for lease ${input.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, heartbeatIntervalMs(input.ttlMs));
  timer.unref?.();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  return stop;
}

/** Resolves the optional lease token file path requested by `writeLeaseFile`. */
export function resolveLeaseFilePath(
  option: AcquireLeaseOptions["writeLeaseFile"],
): string | undefined {
  if (!option) return undefined;
  return option === true ? createTempLeaseFilePath() : path.resolve(option);
}

/** Releases a lease row if the DB exists, returning whether the row existed. */
export function releaseLeaseRow(
  dbPath: string,
  id: number,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): boolean {
  if (!fs.existsSync(dbPath)) return false;
  const db = openLeaseDatabase(dbPath);
  const deadIds = probeDeadLeaseIds(db, os, now());
  try {
    return withImmediateTransaction(db, (tx) => {
      const tickNow = now();
      deleteLeaseRows(tx, deadIds);
      const removed = deleteLeaseRow(tx, id);
      tryGrantQueue(tx, tickNow, skipLimit);
      return removed;
    });
  } finally {
    db.close();
  }
}

/** Builds a scope-bound `Lease` handle with async/sync release and child binding. */
export function buildLeaseHandle(input: {
  id: number;
  ownRow: boolean;
  token: string;
  lineageTokens: readonly string[];
  nested: boolean;
  coveredSemaphores: readonly { scope: string; name: string }[];
  leaseFile: string | undefined;
  dbPath: string;
  ownerPid: number;
  ownerStartTime: string | undefined;
  ownerBootId: string | undefined;
  semaphores: readonly NormalizedSemaphore[];
  minimum: LeaseResourceMinimum | undefined;
  grantedAt: number;
  waitMs: number;
  conflicts: readonly LeaseSemaphoreConflict[];
  os: LeaseOsProbes;
  now: () => number;
  skipLimit: number;
  heartbeatTtlMs?: number | undefined;
}): Lease {
  let released = false;
  const stopHeartbeat =
    input.heartbeatTtlMs !== undefined
      ? startLeaseHeartbeat({
          dbPath: input.dbPath,
          id: input.id,
          token: input.token,
          now: input.now,
          ttlMs: input.heartbeatTtlMs,
          isReleased: () => released,
        })
      : undefined;
  const releaseSync = (): void => {
    if (released) return;
    if (input.ownRow) {
      releaseLeaseRow(
        input.dbPath,
        input.id,
        input.os,
        input.now,
        input.skipLimit,
      );
    }
    if (input.leaseFile !== undefined) removeLeaseFile(input.leaseFile);
    stopHeartbeat?.();
    released = true;
  };
  const release = async (): Promise<void> => {
    releaseSync();
  };
  const bindChild = (pid: number): void => {
    if (released || !input.ownRow || !Number.isInteger(pid) || pid <= 0) return;
    const childStartTime = input.os.processStartTime(pid);
    const db = openLeaseDatabase(input.dbPath);
    try {
      withImmediateTransaction(db, (tx) => {
        insertLeaseChild(tx, input.id, pid, childStartTime);
      });
    } finally {
      db.close();
    }
  };
  return {
    id: input.id,
    token: input.token,
    lineageTokens: [...input.lineageTokens],
    nested: input.nested,
    coveredSemaphores: input.coveredSemaphores.map(({ scope, name }) => ({
      scope,
      name,
    })),
    ...(input.leaseFile !== undefined ? { leaseFile: input.leaseFile } : {}),
    ownerPid: input.ownerPid,
    ...(input.ownerStartTime !== undefined
      ? { ownerStartTime: input.ownerStartTime }
      : {}),
    ...(input.ownerBootId !== undefined
      ? { ownerBootId: input.ownerBootId }
      : {}),
    semaphores: input.semaphores.map(({ scope, name, max, declaredIn }) => ({
      scope,
      name,
      max,
      declaredIn,
    })),
    ...(input.minimum !== undefined ? { minimum: { ...input.minimum } } : {}),
    grantedAt: input.grantedAt,
    waitMs: input.waitMs,
    conflicts: input.conflicts,
    env: () => leaseEnvFor(input.lineageTokens, input.leaseFile),
    bindChild,
    release,
    releaseSync,
    [Symbol.asyncDispose]: release,
  };
}

function deleteRowBestEffort(
  db: Database,
  id: number,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): void {
  const deadIds = probeDeadLeaseIds(db, os, now());
  withImmediateTransaction(db, (tx) => {
    const tickNow = now();
    deleteLeaseRows(tx, deadIds);
    deleteLeaseRow(tx, id);
    tryGrantQueue(tx, tickNow, skipLimit);
  });
}

/** Builds a passthrough handle when outer live leases already cover every requested semaphore. */
export function finishFullyCoveredLease(input: {
  covering: { coveringLeaseIds: number[]; coveringTokens: string[] };
  covered: readonly NormalizedSemaphore[];
  leaseFile: string | undefined;
  dbPath: string;
  ownerPid: number;
  ownerStartTime: string | undefined;
  ownerBootId: string | undefined;
  enqueuedAt: number;
  os: LeaseOsProbes;
  now: () => number;
  skipLimit: number;
}): Lease {
  const lineageTokens = mergeLeaseTokens(input.covering.coveringTokens);
  if (input.leaseFile !== undefined) {
    writeLeaseFile(input.leaseFile, lineageTokens);
  }
  return buildLeaseHandle({
    id: input.covering.coveringLeaseIds[0] ?? 0,
    ownRow: false,
    token: input.covering.coveringTokens[0] ?? "",
    lineageTokens,
    nested: true,
    coveredSemaphores: input.covered,
    leaseFile: input.leaseFile,
    dbPath: input.dbPath,
    ownerPid: input.ownerPid,
    ownerStartTime: input.ownerStartTime,
    ownerBootId: input.ownerBootId,
    semaphores: [],
    minimum: undefined,
    grantedAt: input.enqueuedAt,
    waitMs: 0,
    conflicts: [],
    os: input.os,
    now: input.now,
    skipLimit: input.skipLimit,
  });
}

/** Writes the optional lineage token file and returns the handle for a newly granted lease row. */
export function finalizeAcquiredLease(input: {
  db: Database;
  id: number;
  ownRow?: boolean;
  token: string;
  coveringTokens: readonly string[];
  covered: readonly NormalizedSemaphore[];
  missing: readonly NormalizedSemaphore[];
  leaseFile: string | undefined;
  dbPath: string;
  ownerPid: number;
  ownerStartTime: string | undefined;
  ownerBootId: string | undefined;
  minimum: LeaseRequest["minimum"];
  enqueuedAt: number;
  grant: { grantedAt: number; conflicts: readonly LeaseSemaphoreConflict[] };
  os: LeaseOsProbes;
  now: () => number;
  skipLimit: number;
  heartbeatTtlMs?: number | undefined;
}): Lease {
  const lineageTokens = mergeLeaseTokens(input.coveringTokens, [input.token]);
  if (input.leaseFile !== undefined) {
    try {
      writeLeaseFile(input.leaseFile, lineageTokens);
    } catch (err) {
      deleteRowBestEffort(
        input.db,
        input.id,
        input.os,
        input.now,
        input.skipLimit,
      );
      throw err;
    }
  }
  if (input.heartbeatTtlMs !== undefined) {
    const heartbeatAt = input.now();
    withImmediateTransaction(input.db, (tx) => {
      updateLeaseHeartbeat(
        tx,
        input.id,
        input.token,
        heartbeatAt,
        heartbeatAt + input.heartbeatTtlMs!,
      );
    });
  }
  return buildLeaseHandle({
    id: input.id,
    ownRow: input.ownRow ?? true,
    token: input.token,
    lineageTokens,
    nested: input.covered.length > 0,
    coveredSemaphores: input.covered,
    leaseFile: input.leaseFile,
    dbPath: input.dbPath,
    ownerPid: input.ownerPid,
    ownerStartTime: input.ownerStartTime,
    ownerBootId: input.ownerBootId,
    semaphores: input.missing,
    minimum: input.minimum,
    grantedAt: input.grant.grantedAt,
    waitMs: Math.max(0, input.grant.grantedAt - input.enqueuedAt),
    conflicts: input.grant.conflicts,
    os: input.os,
    now: input.now,
    skipLimit: input.skipLimit,
    heartbeatTtlMs: input.heartbeatTtlMs,
  });
}
