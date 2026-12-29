/** Lease handle construction, finalization, child binding and file-backed publication. */

import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger.js";
import { LeaseLostError } from "./lease-store-errors.js";
import {
  deleteLeaseRow,
  deleteLeaseRowByToken,
  deleteLeaseRows,
  insertLeaseChild,
  openLeaseDatabase,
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

/** Bun's worker can leave the event loop; the DOM's `Worker` type lacks these. */
type BunWorker = Worker & { ref(): void; unref(): void };

function startLeaseHeartbeat(input: {
  dbPath: string;
  id: number;
  token: string;
  now: () => number;
  ttlMs: number;
  isReleased: () => boolean;
  onLeaseLost?: (error: LeaseLostError) => void;
}): () => Promise<void> {
  let stopped = false;
  let worker: BunWorker | undefined;
  let stopping: Promise<void> | undefined;
  // Bun's Worker.terminate() returns nothing; only `close` says the thread and
  // its database handle are gone.
  let closed: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    stopped = true;
    if (worker === undefined || closed === undefined) {
      stopping = Promise.resolve();
      return stopping;
    }
    worker.ref();
    worker.terminate();
    stopping = closed;
    return stopping;
  };
  try {
    worker = new Worker(
      new URL("./lease-heartbeat-worker.ts", import.meta.url),
    ) as BunWorker;
    const started = worker;
    closed = new Promise<void>((resolve) => {
      started.addEventListener("close", () => resolve());
    });
    worker.unref();
    worker.onmessage = (event: { data?: unknown }) => {
      if (stopped) return;
      const report = event.data as
        | { type?: unknown; detail?: unknown }
        | undefined;
      if (report?.type === "lost") {
        if (input.isReleased()) {
          stop();
          return;
        }
        stop();
        const error = new LeaseLostError(
          input.id,
          typeof report.detail === "string" ? report.detail : undefined,
        );
        if (input.onLeaseLost !== undefined) {
          input.onLeaseLost(error);
        } else {
          logger.error(`[lease] ${error.message}`);
          process.exitCode = 126;
        }
      } else if (report?.type === "error") {
        logger.warn(
          `[lease] heartbeat failed for lease ${input.id}: ${typeof report.detail === "string" ? report.detail : "unknown error"}`,
        );
      }
    };
    worker.onerror = (event: { message?: string }) => {
      if (!stopped) {
        logger.warn(
          `[lease] heartbeat worker failed for lease ${input.id}: ${event.message ?? "unknown error"}`,
        );
      }
    };
    worker.postMessage({
      dbPath: input.dbPath,
      id: input.id,
      token: input.token,
      ttlMs: input.ttlMs,
      intervalMs: heartbeatIntervalMs(input.ttlMs),
      clockBase: input.now(),
      epochBase: Date.now(),
    });
  } catch (err) {
    logger.warn(
      `[lease] heartbeat worker could not start for lease ${input.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return stop;
}

/** Resolves the optional lease token file path requested by `writeLeaseFile`. */
export function resolveLeaseFilePath(
  option: AcquireLeaseOptions["writeLeaseFile"],
): string | undefined {
  if (!option) return undefined;
  return option === true ? createTempLeaseFilePath() : path.resolve(option);
}

function releaseLeaseRowInternal(
  dbPath: string,
  id: number,
  token: string | undefined,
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
      const removed =
        token !== undefined
          ? deleteLeaseRowByToken(tx, id, token)
          : deleteLeaseRow(tx, id);
      tryGrantQueue(tx, tickNow, skipLimit);
      return removed;
    });
  } finally {
    db.close();
  }
}

/** Releases a lease row by id and token if the DB exists, returning whether the row was removed. */
export function releaseLeaseRow(
  dbPath: string,
  id: number,
  token: string,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): boolean {
  return releaseLeaseRowInternal(dbPath, id, token, os, now, skipLimit);
}

/** Releases a lease row by id for administrative release, returning whether the row existed. */
export function releaseLeaseRowById(
  dbPath: string,
  id: number,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): boolean {
  return releaseLeaseRowInternal(dbPath, id, undefined, os, now, skipLimit);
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
  onLeaseLost?: (error: LeaseLostError) => void;
}): Lease {
  let releasing = false;
  let released = false;
  let heartbeatStopped: Promise<void> = Promise.resolve();
  const stopHeartbeat =
    input.heartbeatTtlMs !== undefined
      ? startLeaseHeartbeat({
          dbPath: input.dbPath,
          id: input.id,
          token: input.token,
          now: input.now,
          ttlMs: input.heartbeatTtlMs,
          isReleased: () => released || releasing,
          onLeaseLost: input.onLeaseLost,
        })
      : undefined;
  const releaseSync = (): void => {
    if (released || releasing) return;
    releasing = true;
    try {
      if (input.ownRow) {
        releaseLeaseRow(
          input.dbPath,
          input.id,
          input.token,
          input.os,
          input.now,
          input.skipLimit,
        );
      }
      if (input.leaseFile !== undefined) removeLeaseFile(input.leaseFile);
      heartbeatStopped = stopHeartbeat?.() ?? Promise.resolve();
      released = true;
    } finally {
      releasing = false;
    }
  };
  const release = async (): Promise<void> => {
    releaseSync();
    await heartbeatStopped;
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
  token: string,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): void {
  const deadIds = probeDeadLeaseIds(db, os, now());
  withImmediateTransaction(db, (tx) => {
    const tickNow = now();
    deleteLeaseRows(tx, deadIds);
    deleteLeaseRowByToken(tx, id, token);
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
  onLeaseLost?: (error: LeaseLostError) => void;
}): Lease {
  const lineageTokens = mergeLeaseTokens(input.coveringTokens, [input.token]);
  if (input.leaseFile !== undefined) {
    try {
      writeLeaseFile(input.leaseFile, lineageTokens);
    } catch (err) {
      deleteRowBestEffort(
        input.db,
        input.id,
        input.token,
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
    onLeaseLost: input.onLeaseLost,
  });
}
