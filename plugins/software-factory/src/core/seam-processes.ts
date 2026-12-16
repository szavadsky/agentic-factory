/**
 * Process-seam registry and stray reaper. A seam (gate or harness turn) runs
 * detached in its own process group; every process it starts inherits the
 * `FACTORY_SEAM=<launchId>:<seamId>` marker, so a seam's members are found by
 * marker wherever they `cd` or `setsid` to. Unmarked processes — the factory's
 * own helpers, or children that scrubbed their env — are never targets, and
 * neither is the factory's own process group.
 */

import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";
import { currentLaunchId, parseSeamMarker } from "./seam-marker.js";
import {
  addCapturedProofTargets,
  addFreshTargets,
  flattenTargets,
  indexCapturedProofs,
  proofState,
  terminateCapturedGroups,
  unprovenExclusions,
} from "./seam-proof.js";
import { treeGroupsFor } from "./seam-groups.js";
import type { CapturedGroup, EndedSeam, SeamEntry, SeamRoot } from "./types.js";
import {
  occupantStartedAfter,
  reusedRootPids,
  seamTreeMembers,
} from "./seam-tree.js";
import {
  dirKey,
  forgetUnresolved,
  LaunchTakeoverUnresolvedError,
  liveSeamIds,
  liveTrackedPgids,
  recordUnresolved,
  rememberUnresolved,
  SeamCleanupUnresolvedError,
  takeTrackedUnder,
  trackSeamGroup,
  trackedEntryFor,
  unresolvedForDir,
} from "./seam-registry.js";
export { captureSeamTree } from "./seam-capture.js";
export {
  SeamCleanupUnresolvedError,
  seamTreeMembers,
  trackSeamGroup,
  treeGroupsFor,
};

/** Longest the settled stray sweep keeps re-snapshotting after a seam ends. */
export const REAP_SETTLE_MS = 2_000;

/** Poll step between fresh snapshots while a reaped leader is still alive. */
const REAP_SETTLE_POLL_MS = 25;

/** The factory's own process group in `processes`. */
function ownPgid(processes: readonly OsProcess[]): number | undefined {
  return processes.find((proc) => proc.pid === process.pid)?.pgid;
}

/**
 * Groups with a member marked for `launchId` whose seam id `pick` accepts.
 * The factory's own group is never targeted.
 */
function markedGroups(
  processes: readonly OsProcess[],
  launchId: string,
  pick: (seamId: string) => boolean,
): Set<number> {
  const own = ownPgid(processes);
  const targets = new Set<number>();
  for (const proc of processes) {
    if (proc.pid === process.pid || proc.seam === undefined) continue;
    if (proc.pgid <= 1 || proc.pgid === own) continue;
    const marker = parseSeamMarker(proc.seam);
    if (marker?.launchId !== launchId || !pick(marker.seamId)) continue;
    targets.add(proc.pgid);
  }
  return targets;
}

/** Reaps snapshot-proved marked groups, reporting missing proof. */
async function terminateMarked(
  processes: readonly OsProcess[],
  pgids: Iterable<number>,
  captured?: readonly CapturedGroup[],
): Promise<{ readonly unresolved: boolean }> {
  const index = indexCapturedProofs(processes, captured);
  const excluded = unprovenExclusions(processes, index);
  const targets = new Map<number, CapturedGroup[]>();
  addFreshTargets(targets, processes, pgids, index, {
    ownPgid: ownPgid(processes),
    excluded,
  });
  return terminateCapturedGroups(flattenTargets(targets));
}

/**
 * Kills every group with a member carrying a marker of this launch whose seam
 * is no longer live. A live seam's members, unmarked helpers and the
 * factory's own group are never targets. Best-effort sweep: an unavailable
 * process table authorizes no kill and is not a settlement verdict.
 */
export async function reapSeamStrays(
  processes: readonly OsProcess[] | undefined = hostOs().processes(),
): Promise<void> {
  if (processes === undefined) return;
  const live = liveSeamIds();
  const groups = markedGroups(
    processes,
    currentLaunchId(),
    (seamId) => !live.has(seamId),
  );
  await terminateMarked(processes, groups);
}

/**
 * Kills every group with a member carrying `seamId`'s marker of this launch,
 * wherever its cwd is.
 */
export async function reapSeam(
  seamId: string,
  processes: readonly OsProcess[] | undefined = hostOs().processes(),
): Promise<void> {
  if (processes === undefined) return;
  const groups = markedGroups(
    processes,
    currentLaunchId(),
    (id) => id === seamId,
  );
  const result = await terminateMarked(processes, groups);
  if (result.unresolved)
    throw new SeamCleanupUnresolvedError(seamId, undefined);
}

/**
 * Kills every group with a member marked with `launchId`, any seam. A takeover
 * calls this with the dead launch's id; an unavailable table or missing
 * ownership proof throws unresolved.
 */
export async function reapLaunchProcesses(launchId: string): Promise<void> {
  const processes = hostOs().processes();
  if (processes === undefined)
    throw new LaunchTakeoverUnresolvedError(launchId);
  const groups = markedGroups(processes, launchId, () => true);
  const result = await terminateMarked(processes, groups);
  if (result.unresolved) throw new LaunchTakeoverUnresolvedError(launchId);
}

/**
 * Kills the ending seam's whole process tree (re-grouped descendants included),
 * merging captured groups snapshotted before the leader was signalled. A
 * captured group is authorized only by the identity its capture observed; a
 * replacement inside the original root window and its children survive. The
 * factory's own group and other live tracked seam groups are never targets.
 */
async function reapSeamTree(
  pgid: number,
  processes: readonly OsProcess[],
  roots: readonly SeamRoot[],
  captured: readonly CapturedGroup[] = [],
): Promise<boolean> {
  const index = indexCapturedProofs(processes, captured);
  const excluded = unprovenExclusions(processes, index);
  const reusedRoot = reusedRootPids(processes, roots);
  const reused = new Set<number>(reusedRoot);
  for (const id of excluded) reused.add(id);
  const protectedGroups = liveTrackedPgids();
  protectedGroups.delete(pgid);
  const owner = ownPgid(processes);
  const targets = new Map<number, CapturedGroup[]>();
  if (!index.byPgid.has(pgid)) {
    addFreshTargets(
      targets,
      processes,
      treeGroupsFor(pgid, processes, reused),
      index,
      { ownPgid: owner, excluded, protectedGroups },
    );
  }
  addCapturedProofTargets(targets, processes, index, {
    ownPgid: owner,
    excluded,
    protectedGroups,
    reused,
    reusedRoot,
  });
  return (await terminateCapturedGroups(flattenTargets(targets))).unresolved;
}

function ancestryGroups(
  processes: readonly OsProcess[],
  seam: EndedSeam,
  extraSpared: ReadonlySet<number> = new Set(),
): Set<number> {
  const spared = new Set<number>(liveTrackedPgids());
  if (seam.pid !== undefined) spared.delete(seam.pid);
  for (const root of seam.roots) spared.delete(root.pid);
  for (const id of extraSpared) spared.add(id);
  spared.add(process.pid);
  const factoryPgid = ownPgid(processes);
  if (factoryPgid !== undefined) spared.add(factoryPgid);
  const members = seamTreeMembers(processes, seam.roots, spared);
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const groups = new Set<number>();
  for (const pid of members) {
    const pgid = byPid.get(pid)?.pgid;
    if (pgid !== undefined && pgid > 1 && !spared.has(pgid)) {
      groups.add(pgid);
    }
  }
  return groups;
}

async function reapAncestryRoots(
  processes: readonly OsProcess[],
  seam: EndedSeam,
): Promise<boolean> {
  const index = indexCapturedProofs(processes, seam.captured);
  const excluded = unprovenExclusions(processes, index);
  const targets = new Map<number, CapturedGroup[]>();
  addFreshTargets(
    targets,
    processes,
    ancestryGroups(processes, seam, excluded),
    index,
    { ownPgid: ownPgid(processes), excluded },
  );
  return (await terminateCapturedGroups(flattenTargets(targets))).unresolved;
}

/**
 * Groups to kill in a settle snapshot: strays, the leader's tree, ancestry
 * roots and captured groups, each carrying the proof that authorized it.
 * Unprovable captured groups stay in the selection so signaling surfaces
 * unresolved; replaced groups and their children are excluded.
 */
function settleTargets(
  processes: readonly OsProcess[],
  seam: EndedSeam,
  index: ReturnType<typeof indexCapturedProofs>,
  excluded: ReadonlySet<number>,
  reused: ReadonlySet<number>,
  reusedRoot: ReadonlySet<number>,
): Map<number, CapturedGroup[]> {
  const targets = new Map<number, CapturedGroup[]>();
  const owner = ownPgid(processes);
  const live = liveSeamIds();
  const strays = markedGroups(
    processes,
    currentLaunchId(),
    (seamId) => !live.has(seamId),
  );
  addFreshTargets(targets, processes, strays, index, {
    ownPgid: owner,
    excluded,
  });
  const protectedGroups = liveTrackedPgids();
  if (seam.pid !== undefined) protectedGroups.delete(seam.pid);
  const leaderPid = seam.pid;
  if (leaderPid !== undefined && leaderPid > 1) {
    addFreshTargets(
      targets,
      processes,
      treeGroupsFor(leaderPid, processes, reused),
      index,
      { ownPgid: owner, excluded, protectedGroups },
    );
  }
  if (seam.roots.length > 0) {
    addFreshTargets(
      targets,
      processes,
      ancestryGroups(processes, seam, excluded),
      index,
      { ownPgid: owner, excluded },
    );
  }
  addCapturedProofTargets(targets, processes, index, {
    ownPgid: owner,
    excluded,
    protectedGroups,
    reused,
    reusedRoot,
  });
  return targets;
}

/** Whether this snapshot's occupant of the leader pid is still the seam's leader. */
function leaderPresent(
  processes: readonly OsProcess[],
  seam: EndedSeam,
  index: ReturnType<typeof indexCapturedProofs>,
): boolean {
  const leaderPid = seam.pid;
  if (leaderPid === undefined || leaderPid <= 1) return false;
  if (!processes.some((proc) => proc.pid === leaderPid)) return false;
  const proofs = index.byPgid.get(leaderPid);
  if (proofs !== undefined) {
    return proofState(proofs, leaderPid, processes) === "owned";
  }
  const root = seam.roots.find((candidate) => candidate.pid === leaderPid);
  return !occupantStartedAfter(processes, leaderPid, root?.endedAt);
}

/**
 * Reaps strays after a seam ends, settling the process table: each iteration
 * takes a fresh snapshot, kills the stray groups plus the ending seam's leader
 * tree plus ancestry roots and captured groups, and repeats until a snapshot
 * finds nothing left to kill. Returns once the leader is absent from a clean
 * snapshot or the settle deadline passes, polling while the leader is alive.
 *
 * Returns false when a snapshot is unavailable or a live group's ownership
 * cannot be proved (never reads as clean), true once a verified snapshot
 * settles or the deadline passes on verified snapshots.
 */
async function reapSeamStraysSettled(seam: EndedSeam): Promise<boolean> {
  const deadline = Date.now() + REAP_SETTLE_MS;
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined) return false;
    const index = indexCapturedProofs(processes, seam.captured);
    const excluded = unprovenExclusions(processes, index);
    const reusedRoot = reusedRootPids(processes, seam.roots);
    const reused = new Set<number>(reusedRoot);
    for (const id of excluded) reused.add(id);
    const targets = settleTargets(
      processes,
      seam,
      index,
      excluded,
      reused,
      reusedRoot,
    );
    if (targets.size > 0) {
      const result = await terminateCapturedGroups(flattenTargets(targets));
      if (result.unresolved) return false;
      if (Date.now() >= deadline) return true;
      continue;
    }
    if (!leaderPresent(processes, seam, index) || Date.now() >= deadline) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, REAP_SETTLE_POLL_MS));
  }
}

/**
 * Runs the seam-end sequence in order: on an abnormal end with a live leader
 * pid, kills the captured/descendant tree and any marked members of `seamId`;
 * the ancestry reap runs at every end, normal included. Then always releases
 * the seam's live tracking (so lingering members are not self-exempted) and
 * sweeps any remaining strays on a settling loop of fresh snapshots, so a
 * stray spawned by a dying member's TERM trap (born after the first
 * snapshot) is caught by a later one. One verified snapshot feeds the first
 * tree, marked and ancestry selection; captured groups carry the identity
 * observed before their leader was signalled, and missing proof stays
 * unresolved.
 *
 * A settlement snapshot that is unavailable or a live group whose proof is
 * missing releases tracking but throws `SeamCleanupUnresolvedError`: no kill
 * is authorized without proof, the unresolved seam is recorded for
 * `reapGateProcesses`, and only a verified snapshot settles clean. An earlier
 * tree-reap error propagates after a clean settlement.
 */
async function reapPrimarySeams(seam: EndedSeam): Promise<boolean> {
  const treeReap = seam.abnormal && seam.pid !== undefined && seam.pid > 1;
  const hasRoots = seam.roots.some((root) => root.pid > 1);
  if (!treeReap && !hasRoots) return false;
  const processes = hostOs().processes();
  if (processes === undefined) return false;
  let unresolved = false;
  if (treeReap && seam.pid !== undefined) {
    unresolved =
      (await reapSeamTree(seam.pid, processes, seam.roots, seam.captured)) ||
      unresolved;
    const marked = await terminateMarked(
      processes,
      markedGroups(processes, currentLaunchId(), (id) => id === seam.seamId),
      seam.captured,
    );
    unresolved = marked.unresolved || unresolved;
  }
  if (hasRoots) {
    unresolved = (await reapAncestryRoots(processes, seam)) || unresolved;
  }
  return unresolved;
}

export async function endSeam(seam: EndedSeam): Promise<void> {
  let primaryError: unknown;
  let primaryFailed = false;
  let unresolved = false;
  try {
    unresolved = await reapPrimarySeams(seam);
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  }
  const tracked = trackedEntryFor(seam.seamId);
  seam.release?.();
  const settled = await reapSeamStraysSettled(
    seam.abnormal ? seam : { ...seam, pid: undefined },
  );
  if (!settled || unresolved) {
    if (tracked !== undefined) {
      rememberUnresolved(seam.seamId, tracked.dir, seam.pid);
    }
    throw new SeamCleanupUnresolvedError(seam.seamId, tracked?.dir);
  }
  forgetUnresolved(seam.seamId);
  if (primaryFailed) throw primaryError;
}

/**
 * Groups to kill at removal from one verified snapshot, present members only,
 * each carrying the identity that snapshot observed. A recorded pgid is never
 * walked after a failed snapshot — it may name a replacement group; only
 * marker-proven groups from this verified snapshot are reaped for an
 * unresolved seam.
 */
function removalTargets(
  processes: readonly OsProcess[],
  removed: readonly SeamEntry[],
  unresolved: ReturnType<typeof unresolvedForDir>,
): CapturedGroup[] {
  const index = indexCapturedProofs(processes, undefined);
  const excluded = unprovenExclusions(processes, index);
  const owner = ownPgid(processes);
  const targets = new Map<number, CapturedGroup[]>();
  const live = liveSeamIds();
  addFreshTargets(
    targets,
    processes,
    markedGroups(processes, currentLaunchId(), (seamId) => !live.has(seamId)),
    index,
    { ownPgid: owner, excluded },
  );
  const tracked = new Set<number>();
  for (const entry of removed) {
    for (const group of treeGroupsFor(entry.pgid, processes)) {
      tracked.add(group);
    }
  }
  addFreshTargets(targets, processes, tracked, index, {
    ownPgid: owner,
    excluded,
    protectedGroups: liveTrackedPgids(),
  });
  for (const [seamId] of unresolved) {
    addFreshTargets(
      targets,
      processes,
      markedGroups(processes, currentLaunchId(), (id) => id === seamId),
      index,
      { ownPgid: owner, excluded },
    );
  }
  return flattenTargets(targets);
}

/**
 * Kills process groups of seams registered under `dir` (and descendant trees)
 * plus other marked strays, carrying each group's snapshot identity through
 * TERM and KILL. Untracked+unrecorded returns without a snapshot. A recorded
 * failure surfaces even when untracked: a verified snapshot reaps and clears,
 * an unavailable snapshot or missing proof throws `SeamCleanupUnresolvedError`.
 * Removal calls this before deleting the directory; the factory's own group is
 * never a target.
 */
export async function reapGateProcesses(dir: string): Promise<void> {
  const key = dirKey(dir);
  const unresolved = unresolvedForDir(key);
  const removed = takeTrackedUnder(key);
  if (removed.length === 0 && unresolved.length === 0) return;

  const processes = hostOs().processes();
  const seamId = unresolved[0]?.[0] ?? removed[0]?.seamId ?? "unknown";
  if (processes === undefined) {
    recordUnresolved(removed, key);
    throw new SeamCleanupUnresolvedError(seamId, key);
  }
  const result = await terminateCapturedGroups(
    removalTargets(processes, removed, unresolved),
  );
  if (result.unresolved) {
    recordUnresolved(removed, key);
    throw new SeamCleanupUnresolvedError(seamId, key);
  }
  for (const [id] of unresolved) forgetUnresolved(id);
}
