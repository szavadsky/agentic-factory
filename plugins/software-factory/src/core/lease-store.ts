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
import { createHash } from "node:crypto";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { canonicalPath, isENOENT } from "./fs.js";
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
  deleteLeaseRow,
  insertWaitingLease,
  openLeaseDatabase,
  pruneDeadLeases,
  readLeaseRowState,
  retryOnBusy,
  withImmediateTransaction,
} from "./lease-store-db.js";
import {
  DEFAULT_SKIP_LIMIT,
  readStatusFromDb,
  tryGrantQueue,
  validateAndNormalizeSemaphores,
} from "./lease-store-queue.js";
import type {
  AcquireLeaseOptions,
  Lease,
  LeaseOsProbes,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  LeaseStoreStatus,
  MachineResourceSnapshot,
  NormalizedSemaphore,
  ReadLeaseStatusOptions,
  ReleaseLeaseOptions,
} from "./lease-store-types.js";
import { hostOs } from "./os/index.js";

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

function resolveGitCommonDir(repoRoot: string): string | undefined {
  const dotGit = path.join(repoRoot, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
  if (stat.isDirectory()) return canonicalPath(dotGit);
  let text: string;
  try {
    text = fs.readFileSync(dotGit, "utf8");
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return undefined;
  const gitDir = path.resolve(repoRoot, match[1].trim());
  try {
    const common = fs
      .readFileSync(path.join(gitDir, "commondir"), "utf8")
      .trim();
    return canonicalPath(path.resolve(gitDir, common));
  } catch (err) {
    if (!isENOENT(err)) throw err;
    return canonicalPath(gitDir);
  }
}

/**
 * Stable scope key for semaphores declared by a repository so all linked
 * worktrees and launches of that repo share one limit while other repos stay
 * isolated.
 */
export function repoLeaseScope(repoRoot: string): string {
  const common = resolveGitCommonDir(repoRoot);
  const canonical = common ?? canonicalPath(repoRoot);
  const label =
    common !== undefined && path.basename(canonical) === ".git"
      ? path.basename(path.dirname(canonical))
      : path.basename(canonical);
  const digest = createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 8);
  return `repo:${label}-${digest}`;
}

function relevantConflicts(
  conflicts: readonly LeaseSemaphoreConflict[],
  semaphores: readonly NormalizedSemaphore[],
): LeaseSemaphoreConflict[] {
  const keys = new Set(semaphores.map((s) => `${s.scope}\0${s.name}`));
  return conflicts.filter((c) => keys.has(`${c.scope}\0${c.name}`));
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

function releaseLeaseRow(
  dbPath: string,
  id: number,
  os: LeaseOsProbes,
  now: () => number,
  skipLimit: number,
): boolean {
  if (!fs.existsSync(dbPath)) return false;
  const db = openLeaseDatabase(dbPath);
  try {
    return withImmediateTransaction(db, (tx) => {
      pruneDeadLeases(tx, os);
      const removed = deleteLeaseRow(tx, id);
      tryGrantQueue(tx, now(), skipLimit);
      return removed;
    });
  } finally {
    db.close();
  }
}

function buildLeaseHandle(input: {
  id: number;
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
}): Lease {
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    releaseLeaseRow(
      input.dbPath,
      input.id,
      input.os,
      input.now,
      input.skipLimit,
    );
    released = true;
  };
  return {
    id: input.id,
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
    release,
    [Symbol.asyncDispose]: release,
  };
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
    resources: options.resources,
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

async function waitForLeaseGrant(ctx: {
  db: Database;
  leaseId: number;
  ownerPid: number;
  waitLimitMs: number;
  deadline: number;
  pollMs: number;
  skipLimit: number;
  semaphores: readonly NormalizedSemaphore[];
  os: NonNullable<AcquireLeaseOptions["os"]>;
  now: () => number;
  signal: AbortSignal | undefined;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: () => Promise<MachineResourceSnapshot | undefined>;
}): Promise<{
  grantedAt: number;
  conflicts: readonly LeaseSemaphoreConflict[];
}> {
  for (;;) {
    const remaining = ctx.deadline - ctx.now();
    if (remaining > 0 && !ctx.signal?.aborted) {
      await sleepAbortable(Math.min(ctx.pollMs, remaining), ctx.signal);
    }

    const resources = ctx.signal?.aborted
      ? undefined
      : await ctx.sampleResources();
    const tickNow = ctx.now();
    const step = withImmediateTransaction(ctx.db, (tx) => {
      pruneDeadLeases(tx, ctx.os);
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

    if (step.kind === "held") {
      return {
        grantedAt: step.state.grantedAt ?? tickNow,
        conflicts: step.conflicts,
      };
    }
    if (step.kind === "timeout") {
      throw new LeaseWaitTimeoutError(
        ctx.waitLimitMs,
        step.status,
        ctx.leaseId,
      );
    }
    if (step.kind === "missing") {
      throw new Error(
        `lease ${ctx.leaseId} vanished while waiting (owner pid ${ctx.ownerPid})`,
      );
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
  const enqueuedAt = cfg.now();
  const notifyConflicts = createConflictNotifier(cfg.onConflict);

  const db = openLeaseDatabase(cfg.dbPath);
  try {
    const initial = withImmediateTransaction(db, (tx) => {
      pruneDeadLeases(tx, cfg.os);
      const id = insertWaitingLease(tx, {
        ownerPid: cfg.ownerPid,
        ownerStartTime,
        ownerBootId,
        priority: request.priority,
        enqueuedAt,
        waitLimitMs: request.waitLimitMs,
        minimum: request.minimum,
        semaphores,
      });
      const conflicts = relevantConflicts(
        tryGrantQueue(tx, enqueuedAt, cfg.skipLimit, id, initialResources),
        semaphores,
      );
      const state = readLeaseRowState(tx, id);
      return { id, state, conflicts };
    });

    notifyConflicts(initial.conflicts);
    const grant =
      initial.state?.state === "held"
        ? {
            grantedAt: initial.state.grantedAt ?? enqueuedAt,
            conflicts: initial.conflicts,
          }
        : await waitForLeaseGrant({
            db,
            leaseId: initial.id,
            ownerPid: cfg.ownerPid,
            waitLimitMs: request.waitLimitMs,
            deadline: enqueuedAt + request.waitLimitMs,
            pollMs: cfg.pollMs,
            skipLimit: cfg.skipLimit,
            semaphores,
            os: cfg.os,
            now: cfg.now,
            signal: cfg.signal,
            notifyConflicts,
            sampleResources,
          });

    return buildLeaseHandle({
      id: initial.id,
      dbPath: cfg.dbPath,
      ownerPid: cfg.ownerPid,
      ownerStartTime,
      ownerBootId,
      semaphores,
      minimum: request.minimum,
      grantedAt: grant.grantedAt,
      waitMs: Math.max(0, grant.grantedAt - enqueuedAt),
      conflicts: grant.conflicts,
      os: cfg.os,
      now: cfg.now,
      skipLimit: cfg.skipLimit,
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
