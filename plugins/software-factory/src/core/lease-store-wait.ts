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
} from "./lease-store-handle.js";
import { probeDeadLeaseIds } from "./lease-store-owner.js";
import { readStatusFromDb, tryGrantQueue } from "./lease-store-queue.js";
import type {
  LeaseSemaphoreConflict,
  LeaseStoreStatus,
  MachineResourceSnapshot,
  WaitForLeaseGrantContext,
} from "./lease-store-types.js";

const DEAD_LEASE_PRUNE_INTERVAL_MS = 1_000;

function shouldSkipWaitTick(
  ctx: WaitForLeaseGrantContext,
  tickNow: number,
  aborted: boolean,
  pruneDue: boolean,
  heartbeatDue: boolean,
): boolean {
  return (
    !aborted &&
    !ctx.hasMinimum &&
    tickNow < ctx.deadline &&
    !pruneDue &&
    !heartbeatDue &&
    retryOnBusy(
      () => readLeaseRowState(ctx.db, ctx.leaseId)?.state === "waiting",
    )
  );
}

function collectDueDeadLeaseIds(
  ctx: WaitForLeaseGrantContext,
  state: { lastPruneAt: number },
  tickNow: number,
): number[] {
  if (tickNow - state.lastPruneAt < DEAD_LEASE_PRUNE_INTERVAL_MS) return [];
  state.lastPruneAt = tickNow;
  return probeDeadLeaseIds(ctx.db, ctx.os, tickNow);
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
  deadIds: readonly number[],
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

function heartbeatDue(
  ctx: WaitForLeaseGrantContext,
  renewEveryMs: number | undefined,
  lastHeartbeatAt: number,
  tickNow: number,
): boolean {
  return (
    ctx.heartbeatTtlMs !== undefined &&
    renewEveryMs !== undefined &&
    tickNow >= lastHeartbeatAt + renewEveryMs
  );
}

export async function waitForLeaseGrant(ctx: WaitForLeaseGrantContext): Promise<
  | {
      kind: "held";
      grantedAt: number;
      conflicts: readonly LeaseSemaphoreConflict[];
    }
  | { kind: "missing"; conflicts: readonly LeaseSemaphoreConflict[] }
> {
  const renewEveryMs =
    ctx.heartbeatTtlMs !== undefined
      ? heartbeatIntervalMs(ctx.heartbeatTtlMs)
      : undefined;
  let lastHeartbeatAt = ctx.enqueuedAt;
  const pruneState = { lastPruneAt: ctx.now() };
  for (;;) {
    const remaining = ctx.deadline - ctx.now();
    if (remaining > 0 && !ctx.signal?.aborted) {
      await sleepAbortable(Math.min(ctx.pollMs, remaining), ctx.signal);
    }
    const tickNow = ctx.now();
    const aborted = ctx.signal?.aborted === true;
    const pruneDue =
      tickNow - pruneState.lastPruneAt >= DEAD_LEASE_PRUNE_INTERVAL_MS;
    const heartbeatDueNow = heartbeatDue(
      ctx,
      renewEveryMs,
      lastHeartbeatAt,
      tickNow,
    );
    if (shouldSkipWaitTick(ctx, tickNow, aborted, pruneDue, heartbeatDueNow))
      continue;
    const resources = aborted
      ? undefined
      : await ctx.sampleResources(readWaitingResourceMinimums(ctx.db));
    const deadIds = collectDueDeadLeaseIds(ctx, pruneState, tickNow);
    const step = withImmediateTransaction(ctx.db, (tx) =>
      applyWaitTick(
        tx,
        ctx,
        tickNow,
        aborted,
        deadIds,
        resources,
        heartbeatDueNow,
      ),
    );
    if (heartbeatDueNow) lastHeartbeatAt = tickNow;
    if (step.kind === "aborted") throw new LeaseAbortedError();
    ctx.notifyConflicts(step.conflicts);
    if (step.kind === "held") {
      return {
        kind: "held",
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
      return { kind: "missing", conflicts: step.conflicts };
    }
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
