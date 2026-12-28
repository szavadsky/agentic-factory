/** Lease wait loop and plan completion helpers for `acquireLease`. */
import type { Database } from "bun:sqlite";
import { planInitialLease, relevantConflicts } from "./lease-store-acquire.js";
import { hasResourceMinimum } from "./lease-resources.js";
import {
  deleteLeaseRow,
  deleteLeaseRows,
  probeDeadLeaseIds,
  readLeaseRowState,
  retryOnBusy,
  withImmediateTransaction,
} from "./lease-store-db.js";
import {
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "./lease-store-errors.js";
import {
  finalizeAcquiredLease,
  finishFullyCoveredLease,
} from "./lease-store-handle.js";
import { readStatusFromDb, tryGrantQueue } from "./lease-store-queue.js";
import type {
  JoinableLease,
  Lease,
  LeaseRequest,
  LeaseSemaphoreConflict,
  MachineResourceSnapshot,
  NormalizedSemaphore,
} from "./lease-store-types.js";
import { RUN_WAITS_PATH_ENV, withRunWait } from "./run-budget.js";
import type { AcquireLeaseOptions } from "./lease-store-types.js";

const DEAD_LEASE_PRUNE_INTERVAL_MS = 1_000;

type AcquireSetup = {
  db: Database;
  cfg: {
    os: NonNullable<AcquireLeaseOptions["os"]>;
    now: () => number;
    dbPath: string;
    ownerPid: number;
    pollMs: number;
    skipLimit: number;
    signal: AbortSignal | undefined;
    waitsPath: string | undefined;
    onWait: (() => void) | undefined;
    inheritable: boolean;
    joinOwner: boolean;
  };
  request: LeaseRequest;
  semaphores: readonly NormalizedSemaphore[];
  ownerStartTime: string | undefined;
  ownerBootId: string | undefined;
  ownerPidNs: string | undefined;
  outerTokens: readonly string[];
  deadline: number;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  leaseFile: string | undefined;
  sampleResources: () => Promise<MachineResourceSnapshot | undefined>;
  initialResources: MachineResourceSnapshot | undefined;
};

interface WaitForLeaseGrantContext {
  db: Database;
  leaseId: number;
  ownerPid: number;
  waitLimitMs: number;
  deadline: number;
  pollMs: number;
  skipLimit: number;
  ownsRow: boolean;
  hasMinimum: boolean;
  semaphores: readonly NormalizedSemaphore[];
  os: NonNullable<AcquireLeaseOptions["os"]>;
  now: () => number;
  signal: AbortSignal | undefined;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: () => Promise<MachineResourceSnapshot | undefined>;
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

function collectDueDeadLeaseIds(
  ctx: WaitForLeaseGrantContext,
  state: { lastPruneAt: number },
  tickNow: number,
): number[] {
  if (tickNow - state.lastPruneAt < DEAD_LEASE_PRUNE_INTERVAL_MS) return [];
  state.lastPruneAt = tickNow;
  return probeDeadLeaseIds(ctx.db, ctx.os);
}

async function waitForLeaseGrant(ctx: WaitForLeaseGrantContext): Promise<
  | {
      kind: "held";
      grantedAt: number;
      conflicts: readonly LeaseSemaphoreConflict[];
    }
  | { kind: "missing"; conflicts: readonly LeaseSemaphoreConflict[] }
> {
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
    if (shouldSkipWaitTick(ctx, tickNow, aborted, pruneDue)) continue;
    const resources = aborted ? undefined : await ctx.sampleResources();
    const deadIds = collectDueDeadLeaseIds(ctx, pruneState, tickNow);
    const step = withImmediateTransaction(ctx.db, (tx) => {
      deleteLeaseRows(tx, deadIds);
      if (aborted) {
        if (ctx.ownsRow) {
          deleteLeaseRow(tx, ctx.leaseId);
          tryGrantQueue(tx, tickNow, ctx.skipLimit);
        }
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
        if (ctx.ownsRow) {
          deleteLeaseRow(tx, ctx.leaseId);
          tryGrantQueue(tx, tickNow, ctx.skipLimit);
        }
        return { kind: "timeout" as const, status, conflicts };
      }
      return { kind: "waiting" as const, conflicts };
    });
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

async function waitForGrant(input: {
  db: Database;
  cfg: AcquireSetup["cfg"];
  request: LeaseRequest;
  leaseId: number;
  semaphores: readonly NormalizedSemaphore[];
  deadline: number;
  ownsRow: boolean;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: () => Promise<MachineResourceSnapshot | undefined>;
  waitsPath: string | undefined;
}): Promise<
  | {
      kind: "granted";
      grant: {
        grantedAt: number;
        conflicts: readonly LeaseSemaphoreConflict[];
      };
    }
  | { kind: "missing" }
> {
  input.cfg.onWait?.();
  const waitEnv =
    input.waitsPath !== undefined
      ? { [RUN_WAITS_PATH_ENV]: input.waitsPath }
      : process.env;
  const outcome = await withRunWait(
    () =>
      waitForLeaseGrant({
        db: input.db,
        leaseId: input.leaseId,
        ownerPid: input.cfg.ownerPid,
        waitLimitMs: input.request.waitLimitMs,
        deadline: input.deadline,
        pollMs: input.cfg.pollMs,
        skipLimit: input.cfg.skipLimit,
        ownsRow: input.ownsRow,
        hasMinimum: hasResourceMinimum(input.request.minimum),
        semaphores: input.semaphores,
        os: input.cfg.os,
        now: input.cfg.now,
        signal: input.cfg.signal,
        notifyConflicts: input.notifyConflicts,
        sampleResources: input.sampleResources,
      }),
    waitEnv,
  );
  if (outcome.kind === "missing") return { kind: "missing" };
  return {
    kind: "granted",
    grant: {
      grantedAt: outcome.grantedAt,
      conflicts: outcome.conflicts,
    },
  };
}

export function planLease(setup: AcquireSetup, planAt: number) {
  const deadLeaseIds = probeDeadLeaseIds(setup.db, setup.cfg.os);
  return withImmediateTransaction(setup.db, (tx) =>
    planInitialLease(tx, {
      deadLeaseIds,
      request: setup.request,
      semaphores: setup.semaphores,
      ownerPid: setup.cfg.ownerPid,
      ownerStartTime: setup.ownerStartTime,
      ownerBootId: setup.ownerBootId,
      ownerPidNs: setup.ownerPidNs,
      inheritable: setup.cfg.inheritable,
      outerTokens: setup.outerTokens,
      enqueuedAt: planAt,
      skipLimit: setup.cfg.skipLimit,
      os: setup.cfg.os,
      initialResources: setup.initialResources,
      joinOwner: setup.cfg.joinOwner,
    }),
  );
}

type LeasePlan = ReturnType<typeof planLease>;
type OwnLeasePlan = Extract<LeasePlan, { ownRow: true }>;
type PassthroughLeasePlan = Extract<LeasePlan, { ownRow: false }>;

function finishCoveredLease(
  setup: AcquireSetup,
  initial: PassthroughLeasePlan,
  planAt: number,
): Lease {
  return finishFullyCoveredLease({
    covering: initial.covering,
    covered: initial.covered,
    leaseFile: setup.leaseFile,
    dbPath: setup.cfg.dbPath,
    ownerPid: setup.cfg.ownerPid,
    ownerStartTime: setup.ownerStartTime,
    ownerBootId: setup.ownerBootId,
    enqueuedAt: planAt,
    os: setup.cfg.os,
    now: setup.cfg.now,
    skipLimit: setup.cfg.skipLimit,
  });
}

async function finishOwnLease(
  setup: AcquireSetup,
  initial: OwnLeasePlan,
  planAt: number,
): Promise<Lease> {
  setup.notifyConflicts(initial.conflicts);
  let grant: {
    grantedAt: number;
    conflicts: readonly LeaseSemaphoreConflict[];
  } = {
    grantedAt: initial.state?.grantedAt ?? planAt,
    conflicts: initial.conflicts,
  };
  if (initial.state?.state !== "held") {
    const waited = await waitForGrant({
      db: setup.db,
      cfg: setup.cfg,
      request: setup.request,
      leaseId: initial.id,
      semaphores: initial.missing,
      deadline: setup.deadline,
      ownsRow: true,
      notifyConflicts: setup.notifyConflicts,
      sampleResources: setup.sampleResources,
      waitsPath: setup.cfg.waitsPath,
    });
    if (waited.kind === "missing") {
      throw new Error(
        `lease ${initial.id} vanished while waiting (owner pid ${setup.cfg.ownerPid})`,
      );
    }
    grant = waited.grant;
  }
  return finalizeAcquiredLease({
    db: setup.db,
    id: initial.id,
    token: initial.token,
    coveringTokens: initial.covering.coveringTokens,
    covered: initial.covered,
    missing: initial.missing,
    leaseFile: setup.leaseFile,
    dbPath: setup.cfg.dbPath,
    ownerPid: setup.cfg.ownerPid,
    ownerStartTime: setup.ownerStartTime,
    ownerBootId: setup.ownerBootId,
    minimum: initial.minimum,
    enqueuedAt: planAt,
    grant,
    os: setup.cfg.os,
    now: setup.cfg.now,
    skipLimit: setup.cfg.skipLimit,
  });
}

async function finishJoinedLease(
  setup: AcquireSetup,
  initial: PassthroughLeasePlan,
  joined: JoinableLease,
  planAt: number,
): Promise<Lease | undefined> {
  let grant: {
    grantedAt: number;
    conflicts: readonly LeaseSemaphoreConflict[];
  } = {
    grantedAt: joined.grantedAt ?? planAt,
    conflicts: [],
  };
  if (joined.state !== "held") {
    const waited = await waitForGrant({
      db: setup.db,
      cfg: setup.cfg,
      request: setup.request,
      leaseId: joined.id,
      semaphores: initial.missing,
      deadline: setup.deadline,
      ownsRow: false,
      notifyConflicts: setup.notifyConflicts,
      sampleResources: setup.sampleResources,
      waitsPath: setup.cfg.waitsPath,
    });
    if (waited.kind === "missing") {
      if (setup.cfg.now() >= setup.deadline) {
        const status = withImmediateTransaction(setup.db, (tx) =>
          readStatusFromDb(tx, setup.cfg.os, setup.cfg.now()),
        );
        throw new LeaseWaitTimeoutError(setup.request.waitLimitMs, status);
      }
      return undefined;
    }
    grant = waited.grant;
  }
  return finalizeAcquiredLease({
    db: setup.db,
    id: joined.id,
    ownRow: false,
    token: joined.token,
    coveringTokens: initial.covering.coveringTokens,
    covered: initial.covered,
    missing: initial.missing,
    leaseFile: setup.leaseFile,
    dbPath: setup.cfg.dbPath,
    ownerPid: setup.cfg.ownerPid,
    ownerStartTime: setup.ownerStartTime,
    ownerBootId: setup.ownerBootId,
    minimum: initial.minimum,
    enqueuedAt: joined.enqueuedAt,
    grant,
    os: setup.cfg.os,
    now: setup.cfg.now,
    skipLimit: setup.cfg.skipLimit,
  });
}

/** Completes one acquisition plan; undefined asks the caller to re-plan. */
export async function runPlannedLease(
  setup: AcquireSetup,
  initial: LeasePlan,
  planAt: number,
): Promise<Lease | undefined> {
  if (initial.ownRow) return finishOwnLease(setup, initial, planAt);
  if (initial.joined === undefined) {
    return finishCoveredLease(setup, initial, planAt);
  }
  return finishJoinedLease(setup, initial, initial.joined, planAt);
}
