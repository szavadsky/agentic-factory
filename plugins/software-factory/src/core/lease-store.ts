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
  createResourceSampler,
  hasResourceMinimum,
  unmeetableMinimums,
} from "./lease-resources.js";
import { planInitialLease, relevantConflicts } from "./lease-store-acquire.js";
import {
  deleteLeaseRow,
  deleteLeaseRows,
  openLeaseDatabase,
  readLeaseRowState,
  retryOnBusy,
  withImmediateTransaction,
} from "./lease-store-db.js";
import {
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseWaitTimeoutError,
} from "./lease-store-errors.js";

export { repoLeaseScope } from "./lease-store-scope.js";

import {
  finalizeAcquiredLease,
  finishFullyCoveredLease,
  heartbeatIntervalMs,
  releaseLeaseRow,
  resolveHeartbeatTtlMs,
  resolveLeaseFilePath,
  updateLeaseHeartbeat,
} from "./lease-store-handle.js";
import {
  CONTAINER_LEASE_FILE,
  LEASE_FILE_ENV,
  LEASE_TOKEN_ENV,
  resolveOuterLeaseTokens,
} from "./lease-store-nested.js";
import { probeDeadLeases } from "./lease-store-owner.js";
import {
  DEFAULT_SKIP_LIMIT,
  readStatusFromDb,
  tryGrantQueue,
  validateAndNormalizeSemaphores,
} from "./lease-store-queue.js";

export { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "./lease-store-queue.js";

import type {
  AcquireLeaseOptions,
  Lease,
  LeaseRequest,
  LeaseSemaphoreConflict,
  LeaseStoreStatus,
  MachineResourceSnapshot,
  NormalizedSemaphore,
  ReadLeaseStatusOptions,
  ReleaseLeaseOptions,
} from "./lease-store-types.js";
import { hostOs } from "./os/index.js";
import { RUN_WAITS_PATH_ENV, withRunWait } from "./run-budget.js";

export {
  CONTAINER_LEASE_FILE,
  LEASE_FILE_ENV,
  LEASE_TOKEN_ENV,
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseWaitTimeoutError,
};

const DEFAULT_POLL_MS = 25;

// Dead-owner probes run on this cadence outside write transactions because
// macOS probes spawn ps/sysctl.
const DEAD_LEASE_PRUNE_INTERVAL_MS = 1_000;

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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
    waitsPath: options.waitsPath,
    resources: options.resources,
    inheritable: options.inheritable === true,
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

interface WaitForLeaseGrantContext {
  db: Database;
  leaseId: number;
  token: string;
  ownerPid: number;
  enqueuedAt: number;
  waitLimitMs: number;
  deadline: number;
  pollMs: number;
  skipLimit: number;
  heartbeatTtlMs: number | undefined;
  semaphores: readonly NormalizedSemaphore[];
  os: NonNullable<AcquireLeaseOptions["os"]>;
  now: () => number;
  signal: AbortSignal | undefined;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: () => Promise<MachineResourceSnapshot | undefined>;
  hasMinimum: boolean;
}

function shouldSkipWaitTick(
  ctx: WaitForLeaseGrantContext,
  tickNow: number,
  aborted: boolean,
  pruneDue: boolean,
): boolean {
  return (
    !aborted &&
    !ctx.hasMinimum &&
    tickNow < ctx.deadline &&
    !pruneDue &&
    retryOnBusy(
      () => readLeaseRowState(ctx.db, ctx.leaseId)?.state === "waiting",
    )
  );
}

function makeWaitHeartbeat(
  ctx: WaitForLeaseGrantContext,
): ((now: number) => void) | undefined {
  const ttl = ctx.heartbeatTtlMs;
  if (ttl === undefined) return undefined;
  const interval = heartbeatIntervalMs(ttl);
  let nextAt = ctx.enqueuedAt + interval;
  return (now) => {
    if (now < nextAt || ctx.signal?.aborted) return;
    retryOnBusy(() =>
      updateLeaseHeartbeat(ctx.db, ctx.leaseId, ctx.token, now, now + ttl),
    );
    nextAt = now + interval;
  };
}

async function waitForLeaseGrant(ctx: WaitForLeaseGrantContext): Promise<{
  grantedAt: number;
  conflicts: readonly LeaseSemaphoreConflict[];
}> {
  const heartbeat = makeWaitHeartbeat(ctx);
  let lastPruneAt = ctx.enqueuedAt;
  for (;;) {
    const remaining = ctx.deadline - ctx.now();
    if (remaining > 0 && !ctx.signal?.aborted) {
      await sleepAbortable(Math.min(ctx.pollMs, remaining), ctx.signal);
    }

    const tickNow = ctx.now();
    const aborted = ctx.signal?.aborted === true;
    heartbeat?.(tickNow);
    const pruneDue = tickNow - lastPruneAt >= DEAD_LEASE_PRUNE_INTERVAL_MS;
    if (shouldSkipWaitTick(ctx, tickNow, aborted, pruneDue)) continue;

    const resources = aborted ? undefined : await ctx.sampleResources();
    const deadLeases = pruneDue
      ? probeDeadLeases(ctx.db, ctx.os, tickNow)
      : undefined;
    if (pruneDue) lastPruneAt = tickNow;
    const step = withImmediateTransaction(ctx.db, (tx) => {
      if (deadLeases !== undefined) deleteLeaseRows(tx, deadLeases);
      if (ctx.signal?.aborted) {
        deleteLeaseRow(tx, ctx.leaseId);
        tryGrantQueue(tx, tickNow, ctx.skipLimit);
        return { kind: "aborted" as const };
      }
      const conflicts = relevantConflicts(
        tryGrantQueue(tx, tickNow, ctx.skipLimit, undefined, resources),
        ctx.semaphores,
      );
      const state = readLeaseRowState(tx, ctx.leaseId);
      if (state?.state === "held") {
        return { kind: "held" as const, state, conflicts };
      }
      if (state === undefined) {
        return { kind: "missing" as const, conflicts };
      }
      if (tickNow >= ctx.deadline) {
        const status = readStatusFromDb(tx, ctx.os, tickNow);
        deleteLeaseRow(tx, ctx.leaseId);
        tryGrantQueue(tx, tickNow, ctx.skipLimit);
        return { kind: "timeout" as const, status, conflicts };
      }
      return { kind: "waiting" as const, conflicts };
    });

    if (step.kind === "aborted") throw new LeaseAbortedError();

    ctx.notifyConflicts(step.conflicts);

    switch (step.kind) {
      case "held":
        return {
          grantedAt: step.state.grantedAt ?? tickNow,
          conflicts: step.conflicts,
        };
      case "timeout":
        throw new LeaseWaitTimeoutError(
          ctx.waitLimitMs,
          step.status,
          ctx.leaseId,
        );
      case "missing":
        throw new Error(
          `lease ${ctx.leaseId} vanished while waiting (owner pid ${ctx.ownerPid})`,
        );
      case "waiting":
        break;
    }
  }
}

/**
 * Acquires all semaphores in `request` atomically and returns an async
 * disposable lease. Dead or PID-reused holders are pruned automatically.
 */
export async function acquireLease(
  request: LeaseRequest,
  options: AcquireLeaseOptions = {},
): Promise<Lease> {
  const semaphores = validateAndNormalizeSemaphores(request);
  const cfg = resolveAcquireOptions(options);
  if (cfg.signal?.aborted) {
    throw new LeaseAbortedError();
  }

  const sampleResources = createResourceSampler(request.minimum, cfg.resources);
  const initialResources = await sampleResources();
  if (cfg.signal?.aborted) throw new LeaseAbortedError();
  if (initialResources !== undefined) {
    const issues = unmeetableMinimums(request.minimum, initialResources);
    if (issues.length > 0) {
      throw new LeaseImpossibleMinimumError(issues);
    }
  }

  const ownerStartTime = cfg.os.processStartTime(cfg.ownerPid);
  const ownerBootId = cfg.os.bootId();
  const ownerPidNs = cfg.os.pidNamespace?.();
  const outerTokens = resolveOuterLeaseTokens(options);
  const enqueuedAt = cfg.now();
  const notifyConflicts = createConflictNotifier(cfg.onConflict);
  const leaseFile = resolveLeaseFilePath(options.writeLeaseFile);

  const db = openLeaseDatabase(cfg.dbPath);
  try {
    const deadLeases = probeDeadLeases(db, cfg.os, enqueuedAt);
    const initial = withImmediateTransaction(db, (tx) =>
      planInitialLease(tx, {
        deadLeases,
        request,
        semaphores,
        ownerPid: cfg.ownerPid,
        ownerStartTime,
        ownerBootId,
        ownerPidNs,
        inheritable: cfg.inheritable,
        outerTokens,
        enqueuedAt,
        skipLimit: cfg.skipLimit,
        os: cfg.os,
        initialResources,
        heartbeatTtlMs: cfg.heartbeatTtlMs,
      }),
    );

    if (!initial.ownRow) {
      return finishFullyCoveredLease({
        covering: initial.covering,
        covered: initial.covered,
        leaseFile,
        dbPath: cfg.dbPath,
        ownerPid: cfg.ownerPid,
        ownerStartTime,
        ownerBootId,
        enqueuedAt,
        os: cfg.os,
        now: cfg.now,
        skipLimit: cfg.skipLimit,
      });
    }

    notifyConflicts(initial.conflicts);
    let grant: {
      grantedAt: number;
      conflicts: readonly LeaseSemaphoreConflict[];
    };
    if (initial.state?.state === "held") {
      grant = {
        grantedAt: initial.state.grantedAt ?? enqueuedAt,
        conflicts: initial.conflicts,
      };
    } else {
      const waitEnv =
        cfg.waitsPath !== undefined
          ? { [RUN_WAITS_PATH_ENV]: cfg.waitsPath }
          : process.env;
      grant = await withRunWait(
        () =>
          waitForLeaseGrant({
            db,
            leaseId: initial.id,
            token: initial.token,
            ownerPid: cfg.ownerPid,
            enqueuedAt,
            waitLimitMs: request.waitLimitMs,
            deadline: enqueuedAt + request.waitLimitMs,
            pollMs: cfg.pollMs,
            skipLimit: cfg.skipLimit,
            heartbeatTtlMs: cfg.heartbeatTtlMs,
            semaphores: initial.missing,
            os: cfg.os,
            now: cfg.now,
            signal: cfg.signal,
            notifyConflicts,
            sampleResources,
            hasMinimum: hasResourceMinimum(request.minimum),
          }),
        waitEnv,
      );
    }

    return finalizeAcquiredLease({
      db,
      id: initial.id,
      token: initial.token,
      coveringTokens: initial.covering.coveringTokens,
      covered: initial.covered,
      missing: initial.missing,
      leaseFile,
      dbPath: cfg.dbPath,
      ownerPid: cfg.ownerPid,
      ownerStartTime,
      ownerBootId,
      minimum: initial.minimum,
      enqueuedAt,
      grant,
      os: cfg.os,
      now: cfg.now,
      skipLimit: cfg.skipLimit,
      heartbeatTtlMs: cfg.heartbeatTtlMs,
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
