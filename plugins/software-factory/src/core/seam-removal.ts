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
import {
  dirKey,
  forgetUnresolved,
  liveSeamIds,
  liveTrackedPgids,
  recordUnresolved,
  SeamCleanupUnresolvedError,
  takeTrackedUnder,
  unresolvedForDir,
} from "./seam-registry.js";
import type { CapturedGroup } from "./types.js";

/** Longest the settled stray sweep keeps re-snapshotting after a seam ends. */
export const REAP_SETTLE_MS = 2_000;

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
    { ownPgid: owner, excluded },
  );
  for (const [seamId] of unresolved) {
    addFreshTargets(
      targets,
      processes,
      markedGroups(processes, currentLaunchId(), (id) =>
        seamInScope(id, seamId),
      ),
      index,
      { ownPgid: owner, excluded },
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
 * Kills process groups of seams registered under `dir` (and descendant trees)
 * plus other marked strays, carrying each group's snapshot identity through
 * TERM and KILL. Untracked+unrecorded returns without a snapshot. On the
 * first verified snapshot, tracked entries' tree groups are anchored with
 * captured proofs (alongside any stored unresolved captured proofs), so
 * recorded pgids are never re-walked fresh — a later snapshot may show a
 * replacement under them. Then settles on fresh snapshots for up to
 * `REAP_SETTLE_MS`: signals the anchored targets, always re-snapshots after
 * signalling, and returns clean (forgetting unresolved) only when a fresh
 * snapshot finds no anchored targets. A recorded failure surfaces even when
 * untracked: survivors at the settle deadline, missing proof, or an
 * unavailable snapshot records the anchor built so far and throws
 * `SeamCleanupUnresolvedError`. Removal calls this before deleting the
 * directory; the factory's own group is never a target.
 */
export async function reapGateProcesses(dir: string): Promise<void> {
  const key = dirKey(dir);
  const unresolved = unresolvedForDir(key);
  const removed = takeTrackedUnder(key);
  if (removed.length === 0 && unresolved.length === 0) return;

  const seamId = unresolved[0]?.[0] ?? removed[0]?.seamId ?? "unknown";
  const storedProofs: CapturedGroup[] = mergeCapturedProofs(
    [],
    unresolved.flatMap(([, record]) => record.captured),
  );
  let anchored: CapturedGroup[] | undefined;
  const deadline = Date.now() + REAP_SETTLE_MS;
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined) {
      recordUnresolved(removed, key, anchored ?? storedProofs);
      throw new SeamCleanupUnresolvedError(seamId, key);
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
      for (const [id] of unresolved) forgetUnresolved(id);
      return;
    }
    if (Date.now() >= deadline) {
      recordUnresolved(removed, key, currentAnchored);
      throw new SeamCleanupUnresolvedError(seamId, key);
    }
    const result = await terminateCapturedGroups(targets);
    if (result.unresolved) {
      recordUnresolved(removed, key, currentAnchored);
      throw new SeamCleanupUnresolvedError(seamId, key);
    }
  }
}
