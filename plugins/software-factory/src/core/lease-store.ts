/**
 * Machine-wide lease store built on SQLite (`bun:sqlite`).
 *
 * Acquires all requested named semaphores atomically in one transaction,
 * identifies holders by `(pid, processStartTime, bootId)` so killed processes
 * and reused PIDs release capacity automatically, enforces the lowest declared
 * maximum across live processes while letting already-running holders finish,
 * and serves waiters by kernel priority then arrival order with bounded skips.
 */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import {
  planLease,
  planTryLease,
  runPlannedLease,
} from "./lease-store-acquire-run.js";
import {
  sampleResourcesForMinimums,
  unmeetableMinimums,
} from "./lease-resources.js";
import {
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseLostError,
  LeaseTierOrderError,
  LeaseWaitTimeoutError,
} from "./lease-store-errors.js";
import {
  openLeaseDatabase,
  readWaitingResourceMinimums,
  retryOnBusy,
} from "./lease-store-db.js";
export { repoLeaseScope } from "./lease-store-scope.js";
import { resolveHeartbeatTtlMs } from "./lease-heartbeat.js";
import {
  deleteRowBestEffort,
  releaseLeaseRowById,
  resolveLeaseFilePath,
} from "./lease-store-handle.js";
import {
  CONTAINER_LEASE_FILE,
  LEASE_FILE_ENV,
  LEASE_TOKEN_ENV,
  resolveOuterLeaseTokens,
} from "./lease-store-nested.js";
import {
  DEFAULT_SKIP_LIMIT,
  readStatusFromDb,
  validateAndNormalizeSemaphores,
} from "./lease-store-queue.js";
export { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "./lease-store-queue.js";
import type {
  AcquireLeaseOptions,
  CpuHistory,
  Lease,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  LeaseStoreStatus,
  ReadLeaseStatusOptions,
  ReleaseLeaseOptions,
} from "./lease-store-types.js";
import { hostOs } from "./os/index.js";
import { leasePriorityFromEnv } from "./lease-priority.js";

export { CONTAINER_LEASE_FILE, LEASE_FILE_ENV, LEASE_TOKEN_ENV };
export {
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseLostError,
  LeaseTierOrderError,
  LeaseWaitTimeoutError,
};

const DEFAULT_POLL_MS = 25;

const LEASE_DB_ENV = "FACTORY_LEASE_DB";

/** Default SQLite store path for the current user on this machine. */
export function defaultLeaseStorePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[LEASE_DB_ENV];
  if (override) return path.resolve(override);
  const state =
    env.XDG_STATE_HOME || path.join(nodeOs.homedir(), ".local", "state");
  return path.join(state, "factory", "leases.sqlite");
}

function conflictSignature(
  conflicts: readonly LeaseSemaphoreConflict[],
): string {
  return JSON.stringify(conflicts);
}

function resolveAcquireOptions(options: AcquireLeaseOptions) {
  const skipLimit = options.skipLimit ?? DEFAULT_SKIP_LIMIT;
  if (!Number.isInteger(skipLimit) || skipLimit < 0) {
    throw new Error(
      `lease skipLimit must be a non-negative integer, got ${skipLimit}`,
    );
  }
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(
      `lease pollMs must be a positive finite number, got ${pollMs}`,
    );
  }
  return {
    os: options.os ?? hostOs(),
    now: options.now ?? (() => Date.now()),
    dbPath: options.dbPath ?? defaultLeaseStorePath(),
    ownerPid: options.pid ?? process.pid,
    pollMs,
    skipLimit,
    signal: options.signal,
    onConflict: options.onConflict,
    onLeaseLost: options.onLeaseLost,
    onWait: options.onWait,
    waitsPath: options.waitsPath,
    resources: options.resources,
    inheritable: options.inheritable === true,
    joinOwner: options.joinOwner === true,
    heartbeatTtlMs: resolveHeartbeatTtlMs(options.heartbeatTtlMs),
  };
}

function createConflictNotifier(
  onConflict: AcquireLeaseOptions["onConflict"],
): (conflicts: readonly LeaseSemaphoreConflict[]) => void {
  let lastSig = "";
  return (conflicts) => {
    if (onConflict === undefined || conflicts.length === 0) return;
    const sig = conflictSignature(conflicts);
    if (sig === lastSig) return;
    lastSig = sig;
    onConflict(conflicts);
  };
}

/**
 * Acquires all semaphores in `request` atomically and returns an async
 * disposable lease. Dead or PID-reused holders are pruned automatically.
 * With `joinOwner: true`, an existing waiting or held row of the same owner
 * identity and semaphores is joined instead of inserting another row.
 */
export async function acquireLease(
  request: LeaseRequest,
  options: AcquireLeaseOptions = {},
): Promise<Lease> {
  const effective: LeaseRequest & { priority: number } = {
    ...request,
    priority: request.priority ?? leasePriorityFromEnv(options.env),
  };
  const semaphores = validateAndNormalizeSemaphores(effective);
  const cfg = resolveAcquireOptions(options);
  if (cfg.signal?.aborted) throw new LeaseAbortedError();
  const history: CpuHistory = {};
  const sampleResources = (
    minimums: readonly (LeaseResourceMinimum | undefined)[],
  ) => sampleResourcesForMinimums(minimums, cfg.resources, history);
  const initialMinimums: (LeaseResourceMinimum | undefined)[] = [
    effective.minimum,
  ];
  if (fs.existsSync(cfg.dbPath)) {
    let readDb: Database | undefined;
    try {
      readDb = new Database(cfg.dbPath, { readonly: true });
      readDb.exec("PRAGMA busy_timeout = 5000;");
      initialMinimums.push(...readWaitingResourceMinimums(readDb));
    } catch {
      // An unreadable store will be opened by the acquire transaction.
    } finally {
      readDb?.close();
    }
  }
  const initialResources = await sampleResources(initialMinimums);
  if (cfg.signal?.aborted) throw new LeaseAbortedError();
  if (initialResources !== undefined) {
    const issues = unmeetableMinimums(effective.minimum, initialResources);
    if (issues.length > 0) throw new LeaseImpossibleMinimumError(issues);
  }
  const enqueuedAt = cfg.now();
  const db = openLeaseDatabase(cfg.dbPath);
  try {
    const setup = {
      db,
      cfg,
      request: effective,
      semaphores,
      ownerStartTime: cfg.os.processStartTime(cfg.ownerPid),
      ownerBootId: cfg.os.bootId(),
      ownerPidNs: cfg.os.pidNamespace?.(),
      outerTokens: resolveOuterLeaseTokens(options),
      deadline: enqueuedAt + effective.waitLimitMs,
      notifyConflicts: createConflictNotifier(cfg.onConflict),
      leaseFile: resolveLeaseFilePath(options.writeLeaseFile),
      sampleResources,
      initialResources,
    };
    for (;;) {
      const planAt = cfg.now();
      const initial = planLease(setup, planAt);
      try {
        const finished = await runPlannedLease(setup, initial, planAt);
        if (finished !== undefined) {
          return finished;
        }
      } catch (error) {
        // Left behind, this row would be granted later with nobody to release it.
        if (initial.ownRow) {
          deleteRowBestEffort(
            db,
            initial.id,
            initial.token,
            cfg.os,
            cfg.now,
            cfg.skipLimit,
          );
        }
        throw error;
      }
    }
  } finally {
    db.close();
  }
}

/**
 * Attempts to acquire all semaphores in `request` atomically without waiting.
 * Returns `undefined` when the lease cannot be acquired immediately (or when
 * aborted), instead of throwing or waiting. Otherwise behaves like
 * `acquireLease`, including joining an already-held owner row.
 */
export async function tryAcquireLease(
  request: LeaseRequest,
  options: AcquireLeaseOptions = {},
): Promise<Lease | undefined> {
  const effective: LeaseRequest & { priority: number } = {
    ...request,
    priority: request.priority ?? leasePriorityFromEnv(options.env),
  };
  const semaphores = validateAndNormalizeSemaphores(effective);
  const cfg = resolveAcquireOptions(options);
  if (cfg.signal?.aborted) return undefined;
  const history: CpuHistory = {};
  const sampleResources = (
    minimums: readonly (LeaseResourceMinimum | undefined)[],
  ) => sampleResourcesForMinimums(minimums, cfg.resources, history);
  const initialResources = await sampleResources([effective.minimum]);
  if (cfg.signal?.aborted) return undefined;
  if (initialResources !== undefined) {
    const issues = unmeetableMinimums(effective.minimum, initialResources);
    if (issues.length > 0) throw new LeaseImpossibleMinimumError(issues);
  }
  const enqueuedAt = cfg.now();
  const db = openLeaseDatabase(cfg.dbPath);
  try {
    const setup = {
      db,
      cfg,
      request: effective,
      semaphores,
      ownerStartTime: cfg.os.processStartTime(cfg.ownerPid),
      ownerBootId: cfg.os.bootId(),
      ownerPidNs: cfg.os.pidNamespace?.(),
      outerTokens: resolveOuterLeaseTokens(options),
      deadline: enqueuedAt + effective.waitLimitMs,
      notifyConflicts: createConflictNotifier(cfg.onConflict),
      leaseFile: resolveLeaseFilePath(options.writeLeaseFile),
      sampleResources,
      initialResources,
    };
    const planAt = cfg.now();
    const planned = planTryLease(setup, planAt);
    if (planned.refused) return undefined;
    const initial = planned.plan;
    if (
      !initial.ownRow &&
      initial.joined !== undefined &&
      initial.joined.state !== "held"
    ) {
      return undefined;
    }
    try {
      return await runPlannedLease(setup, initial, planAt);
    } catch (error) {
      // Left behind, this row would be granted later with nobody to release it.
      if (initial.ownRow) {
        deleteRowBestEffort(
          db,
          initial.id,
          initial.token,
          cfg.os,
          cfg.now,
          cfg.skipLimit,
        );
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

/**
 * Reads live held leases, waiting requests and conflicting declarations without
 * creating or modifying the store file.
 */
export function readLeaseStoreStatus(
  options: ReadLeaseStatusOptions = {},
): LeaseStoreStatus {
  const dbPath = options.dbPath ?? defaultLeaseStorePath();
  if (!fs.existsSync(dbPath)) {
    return { holds: [], waiting: [], conflicts: [] };
  }
  const os = options.os ?? hostOs();
  const now = options.now ?? (() => Date.now());
  const db = new Database(dbPath, { readonly: true });
  try {
    return retryOnBusy(() => {
      db.exec("PRAGMA busy_timeout = 5000;");
      const leasesTable = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leases'",
        )
        .get();
      if (leasesTable === null) {
        return { holds: [], waiting: [], conflicts: [] };
      }
      return readStatusFromDb(db, os, now());
    });
  } finally {
    db.close();
  }
}

/**
 * Releases a held or waiting lease by id and promotes queued waiters.
 * Idempotent: returns `true` when the row existed and was deleted.
 */
export function releaseLeaseById(
  id: number,
  options: ReleaseLeaseOptions = {},
): boolean {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`lease id must be a positive integer, got ${id}`);
  }
  const skipLimit = options.skipLimit ?? DEFAULT_SKIP_LIMIT;
  if (!Number.isInteger(skipLimit) || skipLimit < 0) {
    throw new Error(
      `lease skipLimit must be a non-negative integer, got ${skipLimit}`,
    );
  }
  return releaseLeaseRowById(
    options.dbPath ?? defaultLeaseStorePath(),
    id,
    options.os ?? hostOs(),
    options.now ?? (() => Date.now()),
    skipLimit,
  );
}
