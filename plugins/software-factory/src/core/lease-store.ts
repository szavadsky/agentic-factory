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
import { planLease, runPlannedLease } from "./lease-store-acquire-run.js";
import { semaphoreKey } from "./lease-store-backpressure.js";
import {
  createResourceSampler,
  unmeetableMinimums,
} from "./lease-resources.js";
import {
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseWaitTimeoutError,
} from "./lease-store-errors.js";
import {
  isLeaseOwnerAlive,
  loadAllRows,
  openLeaseDatabase,
  retryOnBusy,
} from "./lease-store-db.js";
export { repoLeaseScope } from "./lease-store-scope.js";
import { releaseLeaseRow, resolveLeaseFilePath } from "./lease-store-handle.js";
import {
  CONTAINER_LEASE_FILE,
  LEASE_FILE_ENV,
  LEASE_TOKEN_ENV,
  findCoveringLeases,
  resolveOuterLeaseTokens,
} from "./lease-store-nested.js";
import {
  DEFAULT_SKIP_LIMIT,
  MACHINE_LEASE_SCOPE,
  readStatusFromDb,
  validateAndNormalizeSemaphores,
} from "./lease-store-queue.js";
export { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "./lease-store-queue.js";
import type {
  AcquireLeaseOptions,
  Lease,
  LeaseCoverageOptions,
  LeaseRequest,
  LeaseSemaphoreConflict,
  LeaseSemaphoreRequest,
  LeaseStoreStatus,
  ReadLeaseStatusOptions,
  ReleaseLeaseOptions,
} from "./lease-store-types.js";
import { hostOs } from "./os/index.js";

export { CONTAINER_LEASE_FILE, LEASE_FILE_ENV, LEASE_TOKEN_ENV };
export {
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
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
    onWait: options.onWait,
    waitsPath: options.waitsPath,
    resources: options.resources,
    inheritable: options.inheritable === true,
    joinOwner: options.joinOwner === true,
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
  const semaphores = validateAndNormalizeSemaphores(request);
  const cfg = resolveAcquireOptions(options);
  if (cfg.signal?.aborted) throw new LeaseAbortedError();
  const sampleResources = createResourceSampler(request.minimum, cfg.resources);
  const initialResources = await sampleResources();
  if (cfg.signal?.aborted) throw new LeaseAbortedError();
  if (initialResources !== undefined) {
    const issues = unmeetableMinimums(request.minimum, initialResources);
    if (issues.length > 0) throw new LeaseImpossibleMinimumError(issues);
  }
  const enqueuedAt = cfg.now();
  const db = openLeaseDatabase(cfg.dbPath);
  try {
    const setup = {
      db,
      cfg,
      request,
      semaphores,
      ownerStartTime: cfg.os.processStartTime(cfg.ownerPid),
      ownerBootId: cfg.os.bootId(),
      ownerPidNs: cfg.os.pidNamespace?.(),
      outerTokens: resolveOuterLeaseTokens(options),
      deadline: enqueuedAt + request.waitLimitMs,
      notifyConflicts: createConflictNotifier(cfg.onConflict),
      leaseFile: resolveLeaseFilePath(options.writeLeaseFile),
      sampleResources,
      initialResources,
    };
    for (;;) {
      const planAt = cfg.now();
      const initial = planLease(setup, planAt);
      const finished = await runPlannedLease(setup, initial, planAt);
      if (finished !== undefined) return finished;
    }
  } finally {
    db.close();
  }
}

/**
 * Read-only: whether a live outer lease already covers `semaphore` for this
 * process, using the same rules as `planInitialLease` (lease tokens, lease
 * files, inheritable and bound-child ancestry) after ignoring dead leases.
 * Never creates or modifies the store.
 */
export function isSemaphoreCovered(
  semaphore: Pick<LeaseSemaphoreRequest, "name" | "scope">,
  options: LeaseCoverageOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const dbPath = options.dbPath ?? defaultLeaseStorePath(env);
  if (!fs.existsSync(dbPath)) return false;
  const os = options.os ?? hostOs();
  const outerTokens = resolveOuterLeaseTokens({
    env,
    ...(options.outerTokens !== undefined
      ? { outerTokens: options.outerTokens }
      : {}),
    ...(options.leaseFile !== undefined
      ? { leaseFile: options.leaseFile }
      : {}),
  });
  const db = new Database(dbPath, { readonly: true });
  try {
    return retryOnBusy(() => {
      db.exec("PRAGMA busy_timeout = 5000;");
      const leasesTable = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leases'",
        )
        .get();
      if (leasesTable === null) return false;
      const { leases } = loadAllRows(db);
      const liveLeaseIds = new Set<number>();
      for (const row of leases) {
        if (
          isLeaseOwnerAlive(
            {
              pid: row.owner_pid,
              startTime: row.owner_start_time,
              bootId: row.owner_boot_id,
              pidNs: row.pid_ns,
            },
            os,
          )
        ) {
          liveLeaseIds.add(row.id);
        }
      }
      if (liveLeaseIds.size === 0) return false;
      const covering = findCoveringLeases(db, {
        outerTokens,
        startPid: options.pid ?? process.pid,
        currentPidNs: os.pidNamespace?.(),
        os,
        liveLeaseIds,
      });
      const scope = semaphore.scope ?? MACHINE_LEASE_SCOPE;
      return covering.coveredKeys.has(semaphoreKey(scope, semaphore.name));
    });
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
  return releaseLeaseRow(
    options.dbPath ?? defaultLeaseStorePath(),
    id,
    options.os ?? hostOs(),
    options.now ?? (() => Date.now()),
    skipLimit,
  );
}
