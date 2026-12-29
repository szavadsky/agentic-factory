/** Lease wait loop: heartbeats, dead-owner pruning, grant polling and abort handling. */

import type { Database } from "bun:sqlite";
import { relevantConflicts } from "./lease-store-acquire.js";
import {
  deleteLeaseRowByToken,
  deleteLeaseRows,
  readLeaseRowState,
  readWaitingResourceMinimums,
  retryOnBusy,
  withImmediateTransaction,
} from "./lease-store-db.js";
import {
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "./lease-store-errors.js";
import {
  heartbeatIntervalMs,
  updateLeaseHeartbeat,
} from "./lease-heartbeat.js";
import { probeDeadLeaseIds } from "./lease-store-owner.js";
import { readStatusFromDb, tryGrantQueue } from "./lease-store-queue.js";
import type {
  DeadLease,
  LeaseSemaphoreConflict,
  LeaseStoreStatus,
  MachineResourceSnapshot,
  WaitForLeaseGrantContext,
} from "./lease-store-types.js";

/**
 * Longest sleep between looks at its row: what a grant may lag a release. Each
 * wake-up costs CPU, and many processes can wait at once.
 */
const POLL_MAX_MS = 200;
/** Longest gap between a waiter's sampling and dead-owner probes. */
const MAINTENANCE_MAX_MS = 1_000;

/** Changes whenever a lease is granted or released. */
function readHeldSignature(db: Database): string {
  return retryOnBusy(
    () =>
      db
        .query<{ signature: string }, []>(
          `SELECT count(*) || ':' || total(id) AS signature
             FROM leases WHERE state = 'held'`,
        )
        .get()!.signature,
  );
}

type WaitTickStep =
  | { kind: "aborted" }
  | {
      kind: "held";
      state: {
        state: "waiting" | "held";
        enqueuedAt: number;
        grantedAt: number | null;
      };
      conflicts: readonly LeaseSemaphoreConflict[];
    }
  | {
      kind: "missing" | "waiting";
      conflicts: readonly LeaseSemaphoreConflict[];
    }
  | {
      kind: "timeout";
      status: LeaseStoreStatus;
      conflicts: readonly LeaseSemaphoreConflict[];
    };

function renewWaitingHeartbeat(
  tx: Database,
  ctx: WaitForLeaseGrantContext,
  tickNow: number,
): void {
  const ttlMs = ctx.heartbeatTtlMs;
  if (ttlMs === undefined) return;
  updateLeaseHeartbeat(tx, ctx.leaseId, ctx.token, tickNow, tickNow + ttlMs);
}

function applyWaitTick(
  tx: Database,
  ctx: WaitForLeaseGrantContext,
  tickNow: number,
  aborted: boolean,
  deadIds: readonly DeadLease[],
  resources: MachineResourceSnapshot | undefined,
  heartbeatDue: boolean,
): WaitTickStep {
  if (heartbeatDue) renewWaitingHeartbeat(tx, ctx, tickNow);
  deleteLeaseRows(tx, deadIds);
  if (aborted) {
    if (ctx.ownsRow) {
      deleteLeaseRowByToken(tx, ctx.leaseId, ctx.token);
      tryGrantQueue(tx, tickNow, ctx.skipLimit);
    }
    return { kind: "aborted" };
  }
  const conflicts = relevantConflicts(
    tryGrantQueue(tx, tickNow, ctx.skipLimit, undefined, resources),
    ctx.semaphores,
  );
  const state = readLeaseRowState(tx, ctx.leaseId);
  if (state?.state === "held") return { kind: "held", state, conflicts };
  if (state === undefined) return { kind: "missing", conflicts };
  if (tickNow >= ctx.deadline) {
    const status = readStatusFromDb(tx, ctx.os, tickNow);
    if (ctx.ownsRow) {
      deleteLeaseRowByToken(tx, ctx.leaseId, ctx.token);
      tryGrantQueue(tx, tickNow, ctx.skipLimit);
    }
    return { kind: "timeout", status, conflicts };
  }
  return { kind: "waiting", conflicts };
}

/** When one waiter looks again: soon after a change, backing off while nothing moves. */
interface WaitPace {
  sleepMs: number;
  maintenanceMs: number;
  lastMaintenanceAt: number;
  /** Watched only with a resource minimum: a release promotes the rest itself. */
  holds: string | undefined;
  expired: Map<number, { heartbeatAt: number; since: number }>;
}

async function pauseUntilNextPoll(
  ctx: WaitForLeaseGrantContext,
  pace: WaitPace,
): Promise<void> {
  const remaining = ctx.deadline - ctx.now();
  if (remaining <= 0 || ctx.signal?.aborted) return;
  await sleepAbortable(Math.min(pace.sleepMs, remaining), ctx.signal);
  pace.sleepMs = Math.min(pace.sleepMs * 2, Math.max(ctx.pollMs, POLL_MAX_MS));
}

/** Whether the watched holds moved since the last look. */
function noteHolds(ctx: WaitForLeaseGrantContext, pace: WaitPace): boolean {
  if (pace.holds === undefined) return false;
  const holds = readHeldSignature(ctx.db);
  if (holds === pace.holds) return false;
  pace.holds = holds;
  pace.sleepMs = ctx.pollMs;
  return true;
}

/** Samples the machine and probes owners, then schedules the next time. */
async function maintain(
  ctx: WaitForLeaseGrantContext,
  pace: WaitPace,
  tickNow: number,
  holdsChanged: boolean,
): Promise<{
  resources: MachineResourceSnapshot | undefined;
  deadIds: DeadLease[];
}> {
  const resources = await ctx.sampleResources(
    readWaitingResourceMinimums(ctx.db),
  );
  const deadIds = probeDeadLeaseIds(ctx.db, ctx.os, tickNow, pace.expired);
  pace.lastMaintenanceAt = performance.now();
  pace.maintenanceMs = holdsChanged
    ? ctx.pollMs
    : Math.min(MAINTENANCE_MAX_MS, pace.maintenanceMs * 2);
  return { resources, deadIds };
}

type WaitOutcome =
  | {
      kind: "held";
      grantedAt: number;
      conflicts: readonly LeaseSemaphoreConflict[];
    }
  | { kind: "missing"; conflicts: readonly LeaseSemaphoreConflict[] };

/** The wait's outcome, or undefined to keep waiting; abort and timeout throw. */
function settleWaitStep(
  ctx: WaitForLeaseGrantContext,
  step: WaitTickStep,
  tickNow: number,
): WaitOutcome | undefined {
  if (step.kind === "aborted") throw new LeaseAbortedError();
  ctx.notifyConflicts(step.conflicts);
  if (step.kind === "timeout") {
    throw new LeaseWaitTimeoutError(ctx.waitLimitMs, step.status, ctx.leaseId);
  }
  if (step.kind === "held") {
    return {
      kind: "held",
      grantedAt: step.state.grantedAt ?? tickNow,
      conflicts: step.conflicts,
    };
  }
  return step.kind === "missing"
    ? { kind: "missing", conflicts: step.conflicts }
    : undefined;
}

export async function waitForLeaseGrant(
  ctx: WaitForLeaseGrantContext,
): Promise<WaitOutcome> {
  const renewEveryMs =
    ctx.heartbeatTtlMs !== undefined
      ? heartbeatIntervalMs(ctx.heartbeatTtlMs)
      : undefined;
  let lastHeartbeatAt = ctx.enqueuedAt;
  const pace: WaitPace = {
    sleepMs: ctx.pollMs,
    maintenanceMs: ctx.pollMs,
    lastMaintenanceAt: performance.now(),
    holds: ctx.hasMinimum ? readHeldSignature(ctx.db) : undefined,
    expired: new Map(),
  };
  for (;;) {
    await pauseUntilNextPoll(ctx, pace);
    const tickNow = ctx.now();
    const aborted = ctx.signal?.aborted === true;
    const holdsChanged = noteHolds(ctx, pace);
    const maintenanceDue =
      !aborted &&
      (holdsChanged ||
        tickNow >= ctx.deadline ||
        performance.now() - pace.lastMaintenanceAt >= pace.maintenanceMs);
    const heartbeatDue =
      renewEveryMs !== undefined && tickNow >= lastHeartbeatAt + renewEveryMs;
    if (
      !aborted &&
      !maintenanceDue &&
      !heartbeatDue &&
      retryOnBusy(
        () => readLeaseRowState(ctx.db, ctx.leaseId)?.state === "waiting",
      )
    )
      continue;
    const maintained = maintenanceDue
      ? await maintain(ctx, pace, tickNow, holdsChanged)
      : undefined;
    const step = withImmediateTransaction(ctx.db, (tx) =>
      applyWaitTick(
        tx,
        ctx,
        tickNow,
        aborted,
        maintained?.deadIds ?? [],
        maintained?.resources,
        heartbeatDue,
      ),
    );
    if (heartbeatDue) lastHeartbeatAt = tickNow;
    const outcome = settleWaitStep(ctx, step, tickNow);
    if (outcome !== undefined) return outcome;
  }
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
