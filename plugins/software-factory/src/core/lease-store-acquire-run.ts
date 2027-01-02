/** Lease wait loop and plan completion helpers for `acquireLease` and `tryAcquireLease`. */
import type { Database } from "bun:sqlite";
import { hasResourceMinimum } from "./lease-resources.js";
import { planInitialLease } from "./lease-store-acquire.js";
import {
  deleteLeaseRowByToken,
  withImmediateTransaction,
} from "./lease-store-db.js";
import { LeaseWaitTimeoutError } from "./lease-store-errors.js";
import type { LeaseLostError } from "./lease-store-errors.js";
import {
  finalizeAcquiredLease,
  finishFullyCoveredLease,
} from "./lease-store-handle.js";
import { readStatusFromDb, tryGrantQueue } from "./lease-store-queue.js";
import { probeDeadLeaseIds } from "./lease-store-owner.js";
import { waitForLeaseGrant } from "./lease-store-wait.js";
import type {
  JoinableLease,
  Lease,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  MachineResourceSnapshot,
  NormalizedSemaphore,
} from "./lease-store-types.js";
import { RUN_WAITS_PATH_ENV, withRunWait } from "./run-budget.js";
import type { AcquireLeaseOptions } from "./lease-store-types.js";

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
    heartbeatTtlMs: number | undefined;
    onLeaseLost: ((error: LeaseLostError) => void) | undefined;
  };
  request: LeaseRequest & { priority: number };
  semaphores: readonly NormalizedSemaphore[];
  ownerStartTime: string | undefined;
  ownerBootId: string | undefined;
  ownerPidNs: string | undefined;
  outerTokens: readonly string[];
  deadline: number;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  leaseFile: string | undefined;
  sampleResources: (
    minimums: readonly (LeaseResourceMinimum | undefined)[],
  ) => Promise<MachineResourceSnapshot | undefined>;
  initialResources: MachineResourceSnapshot | undefined;
};

async function waitForGrant(input: {
  db: Database;
  cfg: AcquireSetup["cfg"];
  request: LeaseRequest;
  leaseId: number;
  token: string;
  enqueuedAt: number;
  semaphores: readonly NormalizedSemaphore[];
  deadline: number;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: (
    minimums: readonly (LeaseResourceMinimum | undefined)[],
  ) => Promise<MachineResourceSnapshot | undefined>;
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
        token: input.token,
        enqueuedAt: input.enqueuedAt,
        ownerPid: input.cfg.ownerPid,
        waitLimitMs: input.request.waitLimitMs,
        deadline: input.deadline,
        pollMs: input.cfg.pollMs,
        skipLimit: input.cfg.skipLimit,
        heartbeatTtlMs: input.cfg.heartbeatTtlMs,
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

function initialLeaseInput(
  setup: AcquireSetup,
  planAt: number,
  deadLeaseIds: ReturnType<typeof probeDeadLeaseIds>,
) {
  return {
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
    heartbeatTtlMs: setup.cfg.heartbeatTtlMs,
  };
}

export function planLease(setup: AcquireSetup, planAt: number) {
  const deadLeaseIds = probeDeadLeaseIds(setup.db, setup.cfg.os, planAt);
  return withImmediateTransaction(setup.db, (tx) =>
    planInitialLease(tx, initialLeaseInput(setup, planAt, deadLeaseIds)),
  );
}

export function planTryLease(setup: AcquireSetup, planAt: number) {
  const deadLeaseIds = probeDeadLeaseIds(setup.db, setup.cfg.os, planAt);
  return withImmediateTransaction(setup.db, (tx) => {
    const plan = planInitialLease(
      tx,
      initialLeaseInput(setup, planAt, deadLeaseIds),
    );
    if (!plan.ownRow || plan.state?.state === "held") {
      return { refused: false, plan } as const;
    }
    deleteLeaseRowByToken(tx, plan.id, plan.token);
    tryGrantQueue(tx, planAt, setup.cfg.skipLimit);
    return { refused: true } as const;
  });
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
      token: initial.token,
      enqueuedAt: planAt,
      semaphores: initial.missing,
      deadline: setup.deadline,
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
  const lease = await finalizeAcquiredLease({
    db: setup.db,
    id: initial.id,
    ownRow: true,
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
    heartbeatTtlMs: setup.cfg.heartbeatTtlMs,
    onLeaseLost: setup.cfg.onLeaseLost,
  });
  // Only a joined row returns undefined; an own row that vanished throws.
  return lease!;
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
      token: joined.token,
      enqueuedAt: joined.enqueuedAt,
      semaphores: initial.missing,
      deadline: setup.deadline,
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
    heartbeatTtlMs: setup.cfg.heartbeatTtlMs,
    onLeaseLost: setup.cfg.onLeaseLost,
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
