/**
 * Seam removal settlement: kills the process groups registered under a
 * directory with anchored snapshot proofs, re-snapshotting after signalling
 * until a fresh snapshot proves clean or the settle deadline passes with
 * survivors, which stays unresolved.
 */

import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";
import { currentLaunchId, seamInScope, seamIsLive } from "./seam-marker.js";
import {
  addCapturedProofTargets,
  addFreshTargets,
  captureGroupProofs,
  flattenTargets,
  indexCapturedProofs,
  mergeCapturedProofs,
  terminateCapturedGroups,
  unprovenExclusions,
} from "./seam-proof.js";
import { markedGroups, ownPgid, treeGroupsFor } from "./seam-groups.js";
import { JOB_DRAIN_MS, terminateSeamJob } from "./seam-job.js";
import {
  dirKey,
  forgetUnresolved,
  jobBlocker,
  liveSeamIds,
  liveTrackedPgids,
  recordUnresolved,
  SeamCleanupUnresolvedError,
  survivorBlocker,
  TABLE_UNAVAILABLE,
  takeTrackedUnder,
  unprovenBlocker,
  unresolvedForDir,
} from "./seam-registry.js";
import type { CapturedGroup } from "./types.js";

/**
 * Longest the settled stray sweep keeps re-snapshotting after a seam ends.
 * TerminateProcess is asynchronous and a killed process stays in the
 * native table until its threads exit, which on a loaded host lags past
 * 2s (the same reason JOB_DRAIN_MS allows 10s on Windows); a target still
 * in the table at the deadline turns the seam end into cleanup-unresolved
 * infra, so the Windows settle bound matches the drain bound.
 * Non-Windows keeps 2s.
 */
export const REAP_SETTLE_MS =
  hostOs().platform === "windows" ? JOB_DRAIN_MS : 2_000;

/**
 * Groups to kill at removal from one verified snapshot, each carrying the
 * identity that snapshot observed. Tracked groups enter only through their
 * anchor: proofs captured from a verified snapshot (see
 * `reapGateProcesses`), indexed here so owned or missing anchored groups are
 * reaped via their anchored proofs — plus fresh descendant trees of owned
 * groups — without re-walking recorded pgids fresh, which after a failed
 * snapshot might name a replacement group. Marker-proven groups (strays and
 * unresolved seams' marked groups) are selected fresh from this snapshot.
 */
function removalTargets(
  processes: readonly OsProcess[],
  unresolved: ReturnType<typeof unresolvedForDir>,
  anchored: readonly CapturedGroup[],
): CapturedGroup[] {
  const index = indexCapturedProofs(processes, anchored);
  const excluded = unprovenExclusions(processes, index);
  const owner = ownPgid(processes);
  const targets = new Map<number, CapturedGroup[]>();
  const live = liveSeamIds();
  addFreshTargets(
    targets,
    processes,
    markedGroups(
      processes,
      currentLaunchId(),
      (seamId) => !seamIsLive(seamId, live),
    ),
    index,
    { ownPgid: owner, excluded, marked: true },
  );
  for (const [seamId] of unresolved) {
    addFreshTargets(
      targets,
      processes,
      markedGroups(processes, currentLaunchId(), (id) =>
        seamInScope(id, seamId),
      ),
      index,
      { ownPgid: owner, excluded, marked: true },
    );
  }
  addCapturedProofTargets(targets, processes, index, {
    ownPgid: owner,
    excluded,
    protectedGroups: liveTrackedPgids(),
    reused: new Set<number>(excluded),
    reusedRoot: new Set<number>(),
  });
  return flattenTargets(targets);
}

/**
 * Anchored proofs for removal from one verified snapshot: the tree groups of
 * `removed` entries, captured so their identities are anchored before any
 * signalling, alongside any stored unresolved proofs.
 */
function anchorRemovalProofs(
  processes: readonly OsProcess[],
  removed: ReturnType<typeof takeTrackedUnder>,
  storedProofs: readonly CapturedGroup[],
): CapturedGroup[] {
  const anchoredPgids = new Set<number>();
  for (const entry of removed) {
    for (const group of treeGroupsFor(entry.pgid, processes)) {
      anchoredPgids.add(group);
    }
  }
  return mergeCapturedProofs(
    storedProofs,
    captureGroupProofs(processes, anchoredPgids),
  );
}

/**
 * Ids of unresolved records an empty-proof snapshot cannot clear: with no
 * captured proof for the recorded pgid to reprove an identity, a recorded
 * pgid that a verified snapshot still shows with live members is ambiguous
 * (original member or replacement), so the record stays unresolved. Only a
 * captured proof for the recorded pgid lifts that empty-proof ambiguity;
 * unrelated anchors (sibling proofs, killed marked group proofs) do not.
 * The recorded pgid is only inspected here, never signalled from alone;
 * the record clears once a verified snapshot shows the pgid empty.
 */
function emptyProofBlockers(
  processes: readonly OsProcess[],
  unresolved: ReturnType<typeof unresolvedForDir>,
): Set<string> {
  const blocked = new Set<string>();
  for (const [seamId, record] of unresolved) {
    const pgid = record.pgid;
    if (pgid === undefined || pgid <= 1) continue;
    if (record.captured.some((group) => group.pgid === pgid)) continue;
    const occupied = processes.some(
      (proc) =>
        proc.pid !== process.pid && (proc.pgid === pgid || proc.pid === pgid),
    );
    if (occupied) blocked.add(seamId);
  }
  return blocked;
}

/** Terminates each removed seam's job, combining failures across seams. */
async function terminateRemovedJobs(
  seamIds: Iterable<string>,
): Promise<Error | undefined> {
  let failure: Error | undefined;
  for (const seamId of new Set(seamIds)) {
    const jobFailure = await terminateSeamJob(seamId);
    if (jobFailure === undefined) continue;
    failure =
      failure === undefined
        ? jobFailure
        : new Error(`${failure.message}; ${jobFailure.message}`);
  }
  return failure;
}

/** `blocker` plus the failure of the removed seams' jobs, which end regardless. */
async function withJobBlocker(
  blocker: string,
  seamIds: readonly string[],
): Promise<string[]> {
  const jobFailure = await terminateRemovedJobs(seamIds);
  return jobFailure === undefined
    ? [blocker]
    : [blocker, jobBlocker(jobFailure)];
}

/** Records the removal unresolved and throws with what blocked it. */
function throwUnresolvedRemoval(
  removed: ReturnType<typeof takeTrackedUnder>,
  key: string,
  seamId: string,
  captured: readonly CapturedGroup[],
  blockers: readonly string[],
): never {
  recordUnresolved(removed, key, captured);
  throw new SeamCleanupUnresolvedError(seamId, key, blockers);
}

/** Drains removed seams' jobs for a clean snapshot, or stays unresolved. */
async function drainRemovedJobs(
  removed: ReturnType<typeof takeTrackedUnder>,
  key: string,
  seamId: string,
  seamIds: readonly string[],
  captured: readonly CapturedGroup[],
): Promise<void> {
  const jobFailure = await terminateRemovedJobs(seamIds);
  if (jobFailure !== undefined) {
    throwUnresolvedRemoval(removed, key, seamId, captured, [
      jobBlocker(jobFailure),
    ]);
  }
}

/**
 * Settles a snapshot with no targets: drains the removed seams' jobs and
 * forgets every unresolved record the snapshot may clear. A blocked
 * empty-proof record keeps its recorded state — no blanket
 * `recordUnresolved` overwrite with this call's anchor — and throws, leaving
 * only blocked records recorded; removed entries are verified clean here
 * (no targets, jobs drained).
 */
async function settleCleanSnapshot(
  processes: readonly OsProcess[],
  unresolved: ReturnType<typeof unresolvedForDir>,
  removed: ReturnType<typeof takeTrackedUnder>,
  key: string,
  seamId: string,
  seamIds: readonly string[],
  captured: readonly CapturedGroup[],
): Promise<void> {
  await drainRemovedJobs(removed, key, seamId, seamIds, captured);
  const blocked = emptyProofBlockers(processes, unresolved);
  for (const [id] of unresolved) {
    if (!blocked.has(id)) forgetUnresolved(id);
  }
  const blockedRecord = unresolved.find(([id]) => blocked.has(id));
  if (blockedRecord !== undefined) {
    const [blockedId, { pgid }] = blockedRecord;
    throw new SeamCleanupUnresolvedError(blockedId, key, [
      unprovenBlocker(pgid === undefined ? [] : [pgid]),
    ]);
  }
}

/**
 * Kills process groups of seams registered under `dir` (and descendant trees)
 * plus other marked strays, carrying each group's snapshot identity through
 * TERM and KILL. Untracked+unrecorded returns without a snapshot unless
 * `options.forceScan` is set; a forced scan still signals only anchored
 * tracked groups and marked non-live strays proven from a verified snapshot.
 * On the first verified snapshot, tracked entries' tree groups are
 * anchored with captured proofs (alongside any stored unresolved captured
 * proofs), so
 * recorded pgids are never re-walked fresh — a later snapshot may show a
 * replacement under them. Then settles on fresh snapshots for up to
 * `REAP_SETTLE_MS`: signals the anchored targets, always re-snapshots after
 * signalling, and returns clean (forgetting unresolved) only when a fresh
 * snapshot finds no anchored targets and the seam jobs of removed and
 * unresolved entries drain cleanly. An unresolved record with no captured
 * proof for its recorded pgid is the exception: while a verified snapshot
 * still shows live members on its recorded pgid it stays unresolved (and
 * throws) without ever signalling from the recorded pgid alone, clearing
 * only once a verified snapshot shows that pgid empty. The jobs are
 * terminated on every exit
 * path — snapshot unavailable, clean snapshot, settle deadline, and
 * unresolved signal — and a job failure is folded into the unresolved
 * error's reason. A recorded failure surfaces even when
 * untracked: survivors at the settle deadline, missing proof, a failed job
 * termination, or an unavailable snapshot records the anchor built so far and throws
 * `SeamCleanupUnresolvedError`. Removal calls this before deleting the
 * directory; the factory's own group is never a target.
 */
export async function reapGateProcesses(
  dir: string,
  options?: { forceScan?: boolean },
): Promise<void> {
  const key = dirKey(dir);
  const unresolved = unresolvedForDir(key);
  const removed = takeTrackedUnder(key);
  if (!options?.forceScan && removed.length === 0 && unresolved.length === 0)
    return;

  const seamId = unresolved[0]?.[0] ?? removed[0]?.seamId ?? "unknown";
  const seamIds = [
    ...removed.map((entry) => entry.seamId),
    ...unresolved.map(([id]) => id),
  ];
  const storedProofs: CapturedGroup[] = mergeCapturedProofs(
    [],
    unresolved.flatMap(([, record]) => record.captured),
  );
  let anchored: CapturedGroup[] | undefined;
  const deadline = Date.now() + REAP_SETTLE_MS;
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined) {
      if (removed.length === 0 && unresolved.length === 0) return;
      throwUnresolvedRemoval(
        removed,
        key,
        seamId,
        anchored ?? storedProofs,
        await withJobBlocker(TABLE_UNAVAILABLE, seamIds),
      );
    }
    let currentAnchored = anchored;
    if (currentAnchored === undefined) {
      currentAnchored = anchorRemovalProofs(processes, removed, storedProofs);
      anchored = currentAnchored;
    }
    const targets = removalTargets(processes, unresolved, currentAnchored);
    currentAnchored = mergeCapturedProofs(currentAnchored, targets);
    anchored = currentAnchored;
    if (targets.length === 0) {
      await settleCleanSnapshot(
        processes,
        unresolved,
        removed,
        key,
        seamId,
        seamIds,
        currentAnchored,
      );
      return;
    }
    if (Date.now() >= deadline) {
      throwUnresolvedRemoval(
        removed,
        key,
        seamId,
        currentAnchored,
        await withJobBlocker(
          survivorBlocker(
            targets.map((group) => group.pgid),
            REAP_SETTLE_MS,
          ),
          seamIds,
        ),
      );
    }
    const result = await terminateCapturedGroups(targets);
    if (result.unproven.length > 0) {
      throwUnresolvedRemoval(
        removed,
        key,
        seamId,
        currentAnchored,
        await withJobBlocker(unprovenBlocker(result.unproven), seamIds),
      );
    }
  }
}
