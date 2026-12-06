/**
 * Single record-owner identity & liveness predicate shared by launch recovery,
 * dispatch in-flight checks, status views, and containment.
 */

import nodeOs from "node:os";
import path from "node:path";
import { isRunLockFree } from "../cli/lock.js";
import { hostOs } from "../core/os/index.js";
import { currentLaunchId } from "../core/seam-marker.js";
import type {
  CloseOrphansOptions,
  CloseOrphansResult,
  GoalLockProbe,
  RecordLivenessContext,
  RecordLivenessResult,
} from "./record-ownership-types.js";
import type {
  ArtifactStore,
  KernelRuntime,
  Outcome,
  RecordOrphanEvidence,
  RecordOwner,
  StepRecord,
} from "./types.js";

export type {
  CloseOrphansOptions,
  CloseOrphansResult,
  GoalLockProbe,
  RecordLivenessContext,
  RecordLivenessResult,
} from "./record-ownership-types.js";

/** Captures the current process and launch identity for `started.yaml`. */
export function currentRecordOwner(): RecordOwner {
  const osDriver = hostOs();
  const bootId = osDriver.bootId();
  const processStartTime = osDriver.processStartTime(process.pid);
  return {
    launchId: currentLaunchId(),
    pid: process.pid,
    host: nodeOs.hostname(),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(processStartTime !== undefined ? { processStartTime } : {}),
  };
}

/** Reads the goal run-lock state for liveness checks on legacy or foreign-host records. */
export function readGoalLock(
  repoRoot: string,
  goal: string,
  worktreeRoot: string,
): GoalLockProbe {
  return isRunLockFree(repoRoot, `goal-${goal}`, {
    runtimeDir: path.join(worktreeRoot, ".factory-runtime"),
  });
}

/** Builds a liveness context from a kernel runtime, reading the current goal lock. */
export function runtimeLivenessContext(
  runtime: Pick<KernelRuntime, "paths" | "now"> &
    Partial<Pick<KernelRuntime, "target">>,
  overrides: RecordLivenessContext = {},
): RecordLivenessContext {
  const goal = path.basename(runtime.paths.goalDir);
  const repoRoot = runtime.target?.root ?? runtime.paths.repoRoot;
  const goalLock =
    overrides.goalLock ??
    (repoRoot && runtime.paths.worktreeRoot
      ? readGoalLock(repoRoot, goal, runtime.paths.worktreeRoot)
      : { free: true });
  return {
    ...(runtime.now !== undefined ? { now: runtime.now } : {}),
    ...overrides,
    goalLock,
  };
}

/** True when `goalLock` is held by a live holder other than this process's own launch. */
function hasLiveExternalGoalLock(
  goalLock: GoalLockProbe,
  selfPid: number,
  selfLaunchId: string | undefined,
): boolean {
  if (goalLock.free || goalLock.lockInfo === undefined) return false;
  return !(
    goalLock.lockInfo.pid === selfPid &&
    goalLock.lockInfo.launchId === selfLaunchId
  );
}

/** True when `goalLock` is live and held specifically by `owner`. */
function goalLockMatchesOwner(
  goalLock: GoalLockProbe,
  owner: RecordOwner,
): boolean {
  if (goalLock.free || goalLock.lockInfo === undefined) return false;
  const { lockInfo } = goalLock;
  if (lockInfo.host !== owner.host || lockInfo.pid !== owner.pid) return false;
  return (
    lockInfo.launchId === undefined || lockInfo.launchId === owner.launchId
  );
}

interface ResolvedLiveness {
  currentHost: string;
  currentBootId: string | undefined;
  isProcessAlive: (pid: number) => boolean;
  processStartTime: (pid: number) => string | undefined;
  goalLock: GoalLockProbe;
  selfPid: number;
  selfLaunchId: string | undefined;
}

function resolveLivenessContext(
  context: RecordLivenessContext,
): ResolvedLiveness {
  const osDriver = hostOs();
  return {
    currentHost: context.host ?? nodeOs.hostname(),
    currentBootId: "bootId" in context ? context.bootId : osDriver.bootId(),
    isProcessAlive:
      context.isProcessAlive ?? ((pid: number) => osDriver.isProcessAlive(pid)),
    processStartTime:
      context.processStartTime ??
      ((pid: number) => osDriver.processStartTime(pid)),
    goalLock: context.goalLock ?? { free: true },
    selfPid: context.selfPid ?? process.pid,
    selfLaunchId:
      "selfLaunchId" in context ? context.selfLaunchId : currentLaunchId(),
  };
}

function legacyVerdict(resolved: ResolvedLiveness): RecordLivenessResult {
  if (
    hasLiveExternalGoalLock(
      resolved.goalLock,
      resolved.selfPid,
      resolved.selfLaunchId,
    )
  ) {
    return {
      live: true,
      reason: "legacy record with live external goal lock holder",
    };
  }
  return {
    live: false,
    reason: "legacy record without owner identity and no live goal-lock holder",
  };
}

function supersededVerdict(
  owner: RecordOwner,
  resolved: ResolvedLiveness,
): RecordLivenessResult | undefined {
  const { goalLock, selfPid, selfLaunchId } = resolved;
  if (
    !goalLock.free &&
    goalLock.lockInfo?.launchId !== undefined &&
    goalLock.lockInfo.launchId !== owner.launchId
  ) {
    return {
      live: false,
      reason: `goal lock held by launch ${goalLock.lockInfo.launchId}, not ${owner.launchId}`,
    };
  }
  if (
    owner.pid === selfPid &&
    selfLaunchId !== undefined &&
    owner.launchId !== selfLaunchId
  ) {
    return {
      live: false,
      reason: `launch ${owner.launchId} superseded by launch ${selfLaunchId} in pid ${selfPid}`,
    };
  }
  return undefined;
}

function foreignVerdict(
  owner: RecordOwner,
  resolved: ResolvedLiveness,
): RecordLivenessResult {
  return goalLockMatchesOwner(resolved.goalLock, owner)
    ? {
        live: true,
        reason: `foreign host ${owner.host} holds matching goal lock`,
      }
    : {
        live: false,
        reason: `owner host ${owner.host} (current ${resolved.currentHost}) has no matching goal lock`,
      };
}

function sameHostVerdict(
  owner: RecordOwner,
  resolved: ResolvedLiveness,
): RecordLivenessResult {
  const { currentHost, currentBootId, isProcessAlive, processStartTime } =
    resolved;
  if (
    owner.bootId !== undefined &&
    currentBootId !== undefined &&
    owner.bootId !== currentBootId
  ) {
    return {
      live: false,
      reason: `host ${currentHost} rebooted (bootId ${owner.bootId} != ${currentBootId})`,
    };
  }
  if (
    owner.pid <= 0 ||
    !Number.isInteger(owner.pid) ||
    !isProcessAlive(owner.pid)
  ) {
    return {
      live: false,
      reason: `pid ${owner.pid} is not alive on ${currentHost}`,
    };
  }
  if (owner.processStartTime !== undefined) {
    const actualStart = processStartTime(owner.pid);
    if (actualStart !== undefined && actualStart !== owner.processStartTime) {
      return {
        live: false,
        reason: `pid ${owner.pid} reused on ${currentHost} (startTime ${owner.processStartTime} != ${actualStart})`,
      };
    }
    if (actualStart === undefined && !isProcessAlive(owner.pid)) {
      return {
        live: false,
        reason: `pid ${owner.pid} exited on ${currentHost}`,
      };
    }
  }
  return { live: true, reason: `pid ${owner.pid} alive on ${currentHost}` };
}

/**
 * Evaluates whether an unended record's owner is still live.
 * - Legacy records without owner identity are orphans unless an external live goal-lock holder exists.
 * - Unknown-host records are live only while the goal lock holder matches that owner.
 * - Same-host records check boot id, pid liveness, and process start time (guarding pid reuse).
 */
export function assessRecordLiveness(
  record: Pick<StepRecord, "owner" | "endedAt">,
  context: RecordLivenessContext = {},
): RecordLivenessResult {
  if (record.endedAt !== undefined) {
    return { live: false, reason: "record already ended" };
  }
  const resolved = resolveLivenessContext(context);
  const { owner } = record;
  if (owner === undefined) return legacyVerdict(resolved);
  const superseded = supersededVerdict(owner, resolved);
  if (superseded !== undefined) return superseded;
  if (owner.host !== resolved.currentHost) {
    return foreignVerdict(owner, resolved);
  }
  return sameHostVerdict(owner, resolved);
}

/** Boolean wrapper over `assessRecordLiveness`. */
export function isRecordOwnerLive(
  record: Pick<StepRecord, "owner" | "endedAt">,
  context: RecordLivenessContext = {},
): boolean {
  return assessRecordLiveness(record, context).live;
}

/** Sorted task slugs that currently have a live unended record on disk. */
export function liveInFlightSlugs(
  records: readonly StepRecord[],
  context: RecordLivenessContext = {},
): string[] {
  const slugs = new Set<string>();
  for (const record of records) {
    if (record.endedAt !== undefined || record.slug === undefined) continue;
    if (assessRecordLiveness(record, context).live) slugs.add(record.slug);
  }
  return [...slugs].sort();
}

/**
 * True when the record is owned by this process's own launch (same pid and
 * launch id). Dispatch never withholds these: `state.running` is the
 * authority for own turns, so a stale self-owned record never blocks a retry.
 * Status still reports them via `liveInFlightSlugs`.
 */
export function isSelfOwnedRecord(
  record: Pick<StepRecord, "owner">,
  context: RecordLivenessContext = {},
): boolean {
  const resolved = resolveLivenessContext(context);
  return (
    record.owner !== undefined &&
    record.owner.pid === resolved.selfPid &&
    record.owner.launchId === resolved.selfLaunchId
  );
}

async function scanOpenRecords(
  store: ArtifactStore,
  options: CloseOrphansOptions,
): Promise<{
  openByDir: Map<string, StepRecord>;
  adopted: Map<string, Outcome>;
}> {
  const openByDir = new Map<string, StepRecord>();
  const adopted = new Map<string, Outcome>();
  for (const record of await store.listRecords()) {
    if (record.endedAt !== undefined) continue;
    const dir = path.resolve(store.records.dir(record));
    openByDir.set(dir, record);
    if (options.adoptOutcome !== undefined) {
      const outcome = options.adoptOutcome(record);
      if (outcome !== undefined) adopted.set(dir, outcome);
    }
  }
  return { openByDir, adopted };
}

async function settleRecordDir(
  store: ArtifactStore,
  dir: Awaited<ReturnType<ArtifactStore["records"]["dirs"]>>[number],
  record: StepRecord | undefined,
  liveness: RecordLivenessContext,
  adoptedOutcome: Outcome | undefined,
  closedBy: "recovery" | "dispatch",
  checkedAt: string,
): Promise<boolean> {
  const verdict = record
    ? assessRecordLiveness(record, liveness)
    : assessRecordLiveness({ endedAt: undefined }, liveness);
  if (verdict.live) return false;
  const orphan: RecordOrphanEvidence = {
    reason: record
      ? verdict.reason
      : `unparseable started.yaml: ${verdict.reason}`,
    closedBy,
    checkedAt,
  };
  if (adoptedOutcome !== undefined) {
    await store.records.close(dir.name, {
      stop: { kind: "done" },
      ok: true,
      outcome: adoptedOutcome,
      orphan,
    });
  } else {
    await store.records.close(dir.name, {
      stop: { kind: "infra", cause: "crash" },
      ok: false,
      orphan,
    });
  }
  return true;
}

/**
 * Closes every unended record whose owner is dead with evidence in `end.yaml`.
 * Live-owner records are left open; in `recovery` mode, already-ended records
 * are still sealed read-only and valid ingestion outcomes are adopted.
 */
export async function closeOrphanRecords(
  store: ArtifactStore,
  options: CloseOrphansOptions,
): Promise<CloseOrphansResult> {
  const liveness = options.liveness ?? {};
  const { openByDir, adopted } = await scanOpenRecords(store, options);
  const checkedAt = new Date((liveness.now ?? Date.now)()).toISOString();
  let closed = 0;
  let adoptedCount = 0;
  for (const dir of await store.records.dirs()) {
    if (!dir.started) continue;
    if (dir.ended) {
      if (options.closedBy === "recovery") await store.records.seal(dir.name);
      continue;
    }
    const resolved = path.resolve(dir.path);
    const record = openByDir.get(resolved);
    const didClose = await settleRecordDir(
      store,
      dir,
      record,
      liveness,
      adopted.get(resolved),
      options.closedBy,
      checkedAt,
    );
    if (didClose) {
      closed += 1;
      if (adopted.has(resolved)) adoptedCount += 1;
    }
  }
  return { closed, adopted: adoptedCount };
}

/**
 * Reconciles unended records on disk not tracked by `activeSlugs`: dead-owner
 * orphans are closed immediately with evidence in `end.yaml`, and slugs with
 * live external owners are returned so dispatch does not double-dispatch them.
 */
export async function reconcileInFlightRecords(
  runtime: KernelRuntime,
  activeSlugs: ReadonlySet<string>,
  records: StepRecord[],
): Promise<{ records: StepRecord[]; externalRunning: string[] }> {
  const unended = records.filter(
    (rec) =>
      rec.endedAt === undefined &&
      (rec.slug === undefined || !activeSlugs.has(rec.slug)),
  );
  if (unended.length === 0) return { records, externalRunning: [] };
  const liveness = runtimeLivenessContext(runtime);
  const hasDead = unended.some(
    (rec) => !assessRecordLiveness(rec, liveness).live,
  );
  let settled = records;
  if (hasDead) {
    await closeOrphanRecords(runtime.store, {
      closedBy: "dispatch",
      liveness,
    });
    settled = await runtime.store.listRecords();
  }
  const externalRunning = liveInFlightSlugs(
    settled.filter((rec) => !isSelfOwnedRecord(rec, liveness)),
    liveness,
  ).filter((slug) => !activeSlugs.has(slug));
  return { records: settled, externalRunning };
}
