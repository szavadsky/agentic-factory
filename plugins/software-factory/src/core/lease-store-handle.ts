/** Lease handle construction, finalization, child binding and file-backed publication. */

import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import {
  startLeaseHeartbeat,
  updateLeaseHeartbeat,
} from "./lease-heartbeat.js";
import { logger } from "./logger.js";
import { errorMessage } from "./text.js";
import { LeaseLostError } from "./lease-store-errors.js";
import {
  deleteLeaseRow,
  deleteLeaseRowByToken,
  deleteLeaseRows,
  insertLeaseChild,
  openLeaseDatabase,
  readLeaseRowState,
  updateLeaseOwner,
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
  stopHeartbeat?: (() => Promise<void>) | undefined;
}): Lease {
  let releasing = false;
  let released = false;
  let heartbeatStopped: Promise<void> = Promise.resolve();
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
      heartbeatStopped = input.stopHeartbeat?.() ?? Promise.resolve();
      released = true;
    } finally {
      releasing = false;
    }
  };
  const release = async (): Promise<void> => {
    releaseSync();
    await heartbeatStopped;
  };
  const bindChildAt = (pid: number, extendsLifetime: boolean): void => {
    if (released || !input.ownRow || !Number.isInteger(pid) || pid <= 0) return;
    const childStartTime = input.os.processStartTime(pid);
    const db = openLeaseDatabase(input.dbPath);
    try {
      withImmediateTransaction(db, (tx) => {
        insertLeaseChild(tx, input.id, pid, childStartTime, extendsLifetime);
        // Transferring the owner to the bound command keeps older builds'
        // owner-only liveness probe from pruning the row while the command lives.
        // Callers restore ownership via restoreOwner before draining the command.
        if (extendsLifetime) {
          if (input.ownerPid !== pid) {
            // Record the original owner as a lifetime child so liveness stays
            // true across the command reap-to-restore-owner gap, when the
            // command may have exited but ownership has not been restored yet.
            insertLeaseChild(
              tx,
              input.id,
              input.ownerPid,
              input.ownerStartTime,
              true,
            );
          }
          updateLeaseOwner(tx, input.id, input.token, pid, childStartTime);
        }
      });
    } finally {
      db.close();
    }
  };
  const bindChild = (pid: number): void => bindChildAt(pid, false);
  const bindCommand = (pid: number): void => bindChildAt(pid, true);
  const restoreOwner = (): void => {
    if (released || !input.ownRow) return;
    const db = openLeaseDatabase(input.dbPath);
    try {
      withImmediateTransaction(db, (tx) => {
        updateLeaseOwner(
          tx,
          input.id,
          input.token,
          input.ownerPid,
          input.ownerStartTime,
        );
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
    semaphores: input.semaphores.map(
      ({ scope, name, max, declaredIn, tier }) => ({
        scope,
        name,
        max,
        declaredIn,
        tier,
      }),
    ),
    ...(input.minimum !== undefined ? { minimum: { ...input.minimum } } : {}),
    grantedAt: input.grantedAt,
    waitMs: input.waitMs,
    conflicts: input.conflicts,
    env: () => leaseEnvFor(input.lineageTokens, input.leaseFile),
    bindChild,
    bindCommand,
    restoreOwner,
    release,
    releaseSync,
    [Symbol.asyncDispose]: release,
  };
}

/** Removes a failed acquisition's row; never masks why it failed. */
export function deleteRowBestEffort(
  db: Database,
  id: number,
  token: string,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): void {
  try {
    const deadIds = probeDeadLeaseIds(db, os, now());
    withImmediateTransaction(db, (tx) => {
      const tickNow = now();
      deleteLeaseRows(tx, deadIds);
      deleteLeaseRowByToken(tx, id, token);
      tryGrantQueue(tx, tickNow, skipLimit);
    });
  } catch (error) {
    logger.warn(`[lease] could not remove lease ${id}: ${errorMessage(error)}`);
  }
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

/**
 * Writes the optional lineage token file, starts the heartbeat and returns the
 * handle for a granted row. A joined row its owner released meanwhile returns
 * undefined, so the caller plans again.
 */
export async function finalizeAcquiredLease(input: {
  db: Database;
  id: number;
  ownRow: boolean;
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
  heartbeatTtlMs: number | undefined;
  onLeaseLost: ((error: LeaseLostError) => void) | undefined;
}): Promise<Lease | undefined> {
  const lineageTokens = mergeLeaseTokens(input.coveringTokens, [input.token]);
  if (input.leaseFile !== undefined) {
    writeLeaseFile(input.leaseFile, lineageTokens);
  }
  const ttlMs = input.heartbeatTtlMs;
  let stopHeartbeat: (() => Promise<void>) | undefined;
  let granted = false;
  try {
    if (ttlMs !== undefined) {
      stopHeartbeat = await startLeaseHeartbeat({
        dbPath: input.dbPath,
        id: input.id,
        token: input.token,
        now: input.now,
        ttlMs,
        onLeaseLost: input.onLeaseLost,
      });
    }
    // Checked after the last await: the row must still exist when handed out.
    granted = withImmediateTransaction(input.db, (tx) => {
      if (ttlMs === undefined) {
        return readLeaseRowState(tx, input.id) !== undefined;
      }
      const at = input.now();
      return updateLeaseHeartbeat(tx, input.id, input.token, at, at + ttlMs);
    });
  } finally {
    if (!granted) {
      await stopHeartbeat?.();
      if (input.leaseFile !== undefined) removeLeaseFile(input.leaseFile);
    }
  }
  if (!granted) {
    if (!input.ownRow) return undefined;
    throw new LeaseLostError(input.id, "row removed before hand-out");
  }
  return buildLeaseHandle({
    id: input.id,
    ownRow: input.ownRow,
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
    stopHeartbeat,
  });
}
