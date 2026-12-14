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
import type { EndedSeam, SeamEntry, SeamRoot } from "./types.js";
import {
  lastRootExit,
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
export { SeamCleanupUnresolvedError, seamTreeMembers, trackSeamGroup };

/** Grace between SIGTERM and SIGKILL on a reaped group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd group to exit within the grace. */
const REAP_POLL_MS = 20;

/** Longest the settled stray sweep keeps re-snapshotting after a seam ends. */
export const REAP_SETTLE_MS = 2_000;

/** Poll step between fresh snapshots while a reaped leader is still alive. */
const REAP_SETTLE_POLL_MS = 25;

/**
 * Groups with a member marked for `launchId` whose seam id `pick` accepts.
 * The factory's own group is never targeted.
 */
function markedGroups(
  processes: readonly OsProcess[],
  launchId: string,
  pick: (seamId: string) => boolean,
): Set<number> {
  const ownPgid = processes.find((proc) => proc.pid === process.pid)?.pgid;
  const targets = new Set<number>();
  for (const proc of processes) {
    if (proc.pid === process.pid || proc.seam === undefined) continue;
    if (proc.pgid <= 1 || proc.pgid === ownPgid) continue;
    const marker = parseSeamMarker(proc.seam);
    if (marker?.launchId !== launchId || !pick(marker.seamId)) continue;
    targets.add(proc.pgid);
  }
  return targets;
}

/** Groups of this launch's marked processes whose seam is no longer live. */
function strayGroups(processes: readonly OsProcess[]): Set<number> {
  const live = liveSeamIds();
  return markedGroups(
    processes,
    currentLaunchId(),
    (seamId) => !live.has(seamId),
  );
}

/** Indexes processes by pid and by parent pid. */
function indexProcesses(processes: readonly OsProcess[]): {
  byPid: Map<number, OsProcess>;
  childrenByPpid: Map<number, OsProcess[]>;
} {
  const byPid = new Map<number, OsProcess>();
  const childrenByPpid = new Map<number, OsProcess[]>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    let list = childrenByPpid.get(proc.ppid);
    if (list === undefined) {
      list = [];
      childrenByPpid.set(proc.ppid, list);
    }
    list.push(proc);
  }
  return { byPid, childrenByPpid };
}

/** No snapshot-proven pid reuser; the default for tables without start times. */
const NO_REUSED_PIDS: ReadonlySet<number> = new Set();

/** Whether a candidate group may be targeted by `treeGroupsFor`. */
function isTargetGroup(
  group: number,
  ownPgid: number | undefined,
  otherTracked: ReadonlySet<number>,
  reused: ReadonlySet<number> = NO_REUSED_PIDS,
): boolean {
  return (
    group > 1 &&
    group !== ownPgid &&
    !otherTracked.has(group) &&
    !reused.has(group)
  );
}

/** Whether `proc` is a seed for the tree rooted at `pgid`. */
function isTreeSeed(
  proc: OsProcess,
  pgid: number,
  reused: ReadonlySet<number>,
): boolean {
  if (proc.pid === process.pid) return false;
  if (reused.has(proc.pid)) return false;
  return proc.pid === pgid || proc.pgid === pgid;
}

/** Whether `child` joins the walk from `current`. */
function isTreeChild(
  child: OsProcess,
  visited: ReadonlySet<number>,
  otherTracked: ReadonlySet<number>,
  reused: ReadonlySet<number>,
): boolean {
  if (child.pid === process.pid || visited.has(child.pid)) return false;
  if (reused.has(child.pid)) return false;
  return !otherTracked.has(child.pgid);
}

/**
 * Process groups in the tree rooted at `pgid` (including re-grouped
 * descendants), excluding init, the factory's own group, any other live
 * tracked seam group, and the pids `reused` proves belong to a pid reuser.
 */
export function treeGroupsFor(
  pgid: number,
  processes: readonly OsProcess[],
  reused: ReadonlySet<number> = NO_REUSED_PIDS,
): Set<number> {
  if (pgid <= 1) return new Set();
  const { byPid, childrenByPpid } = indexProcesses(processes);
  const ownPgid = byPid.get(process.pid)?.pgid;
  const otherTracked = liveTrackedPgids();
  otherTracked.delete(pgid);

  const visited = new Set<number>();
  const queue = processes.filter((proc) => {
    if (!isTreeSeed(proc, pgid, reused)) return false;
    visited.add(proc.pid);
    return true;
  });

  const groups = new Set<number>();
  if (isTargetGroup(pgid, ownPgid, otherTracked, reused)) {
    groups.add(pgid);
  }

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (current === undefined) continue;
    if (isTargetGroup(current.pgid, ownPgid, otherTracked, reused)) {
      groups.add(current.pgid);
    }
    for (const child of childrenByPpid.get(current.pid) ?? []) {
      if (!isTreeChild(child, visited, otherTracked, reused)) continue;
      visited.add(child.pid);
      queue.push(child);
    }
  }

  return groups;
}

/** Sends SIGTERM to live groups, waits up to the grace period, then SIGKILLs survivors. */
async function terminateGroups(groups: Iterable<number>): Promise<void> {
  const os = hostOs();
  const live = Array.from(groups).filter((group) => os.isGroupAlive(group));
  if (live.length === 0) return;
  for (const group of live) os.killGroup(group, "SIGTERM");
  const deadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < deadline &&
    live.some((group) => os.isGroupAlive(group))
  ) {
    await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
  }
  for (const group of live) {
    if (os.isGroupAlive(group)) os.killGroup(group, "SIGKILL");
  }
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
  await terminateGroups(strayGroups(processes));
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
  await terminateGroups(groups);
}

/**
 * Kills every group with a member marked with `launchId`, any seam. A takeover
 * calls this with the dead launch's id; an unavailable table throws unresolved.
 */
export async function reapLaunchProcesses(launchId: string): Promise<void> {
  const processes = hostOs().processes();
  if (processes === undefined)
    throw new LaunchTakeoverUnresolvedError(launchId);
  const groups = markedGroups(processes, launchId, () => true);
  await terminateGroups(groups);
}

/**
 * Snapshots all process groups currently in `pgid`'s tree (including
 * re-grouped descendants), excluding init, the factory's own group, and other
 * live tracked seam groups. Call before terminating `pgid` so reparented
 * descendants remain identifiable even if the leader exits immediately.
 * Settlement re-reads the process table strictly in `endSeam`.
 */
export function captureSeamTree(pgid: number): number[] {
  return Array.from(treeGroupsFor(pgid, hostOs().processes() ?? []));
}

/**
 * Kills the ending seam's whole process tree (re-grouped descendants included),
 * merging any `captured` groups snapshotted before the leader was signalled.
 * On a snapshot with start times, a root pid's reuser and the processes it
 * spawned are spared, and a captured group whose live occupant started after
 * the exit of the root it was captured from (the latest root exit when that
 * root is absent) is not the captured process. The factory's own
 * group and other live tracked seam groups are never targets.
 */
async function reapSeamTree(
  pgid: number,
  processes: readonly OsProcess[],
  roots: readonly SeamRoot[],
  captured: readonly number[] = [],
): Promise<void> {
  const reused = reusedRootPids(processes, roots);
  const groups = treeGroupsFor(pgid, processes, reused);
  if (captured.length > 0) {
    const ownPgid = processes.find((proc) => proc.pid === process.pid)?.pgid;
    const otherTracked = liveTrackedPgids();
    otherTracked.delete(pgid);
    const lastRootEnd = lastRootExit(roots);
    const capturedAtExit =
      roots.find((root) => root.pid === pgid)?.endedAt ?? lastRootEnd;
    for (const candidate of captured) {
      if (reused.has(candidate)) continue;
      if (occupantStartedAfter(processes, candidate, capturedAtExit)) continue;
      if (isTargetGroup(candidate, ownPgid, otherTracked)) {
        groups.add(candidate);
      }
      for (const descendant of treeGroupsFor(candidate, processes, reused)) {
        if (!otherTracked.has(descendant)) groups.add(descendant);
      }
    }
  }
  await terminateGroups(groups);
}

function ancestryGroups(
  processes: readonly OsProcess[],
  seam: EndedSeam,
): Set<number> {
  const spared = liveTrackedPgids();
  if (seam.pid !== undefined) spared.delete(seam.pid);
  for (const root of seam.roots) spared.delete(root.pid);
  spared.add(process.pid);
  const factoryPgid = processes.find((proc) => proc.pid === process.pid)?.pgid;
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
): Promise<void> {
  await terminateGroups(ancestryGroups(processes, seam));
}

/**
 * Groups to kill in a settle snapshot: the strays plus the leader's tree
 * plus ancestry roots, keeping only pgids that still have a member in the
 * snapshot. A root pid's reuser is not part of the leader's tree.
 */
function settleGroups(
  processes: readonly OsProcess[],
  seam: EndedSeam,
): Set<number> {
  const groups = strayGroups(processes);
  const reused = reusedRootPids(processes, seam.roots);
  const leaderPid = seam.pid;
  if (leaderPid !== undefined && leaderPid > 1) {
    for (const group of treeGroupsFor(leaderPid, processes, reused)) {
      groups.add(group);
    }
  }
  if (seam.roots.length > 0) {
    for (const group of ancestryGroups(processes, seam)) {
      groups.add(group);
    }
  }
  // Drop groups with no member left in this snapshot: treeGroupsFor adds the
  // leader's pgid even when that group is already extinct.
  const present = new Set(processes.map((proc) => proc.pgid));
  for (const group of groups) {
    if (!present.has(group)) groups.delete(group);
  }
  return groups;
}

/** Whether this snapshot's occupant of the leader pid is still the seam's leader. */
function leaderPresent(
  processes: readonly OsProcess[],
  seam: EndedSeam,
): boolean {
  const leaderPid = seam.pid;
  if (leaderPid === undefined || leaderPid <= 1) return false;
  if (!processes.some((proc) => proc.pid === leaderPid)) return false;
  const root = seam.roots.find((candidate) => candidate.pid === leaderPid);
  return !occupantStartedAfter(processes, leaderPid, root?.endedAt);
}

/**
 * Reaps strays after a seam ends, settling the process table: each iteration
 * takes a fresh snapshot, kills the stray groups plus the ending seam's leader
 * tree plus ancestry roots, and repeats until a snapshot finds nothing left to kill. Returns once
 * the leader is absent from a clean snapshot or the settle deadline passes,
 * polling while the leader is still alive.
 *
 * Returns false when a snapshot is unavailable (never reads as clean), true
 * once a verified snapshot settles or the deadline passes on verified snapshots.
 */
async function reapSeamStraysSettled(seam: EndedSeam): Promise<boolean> {
  const deadline = Date.now() + REAP_SETTLE_MS;
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined) return false;
    const groups = settleGroups(processes, seam);
    if (groups.size > 0) {
      await terminateGroups(groups);
      if (Date.now() >= deadline) return true;
      continue;
    }
    if (!leaderPresent(processes, seam) || Date.now() >= deadline) {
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
 * tree, marked and ancestry selection; on that snapshot a root pid's reuser
 * and the processes it spawned are spared.
 *
 * A settlement snapshot that is unavailable releases tracking but throws
 * `SeamCleanupUnresolvedError`: no kill is authorized from that read, the
 * unresolved seam is recorded for `reapGateProcesses`, and only a verified
 * snapshot settles clean. An earlier tree-reap error propagates after a
 * clean settlement.
 */
export async function endSeam(seam: EndedSeam): Promise<void> {
  let primaryError: unknown;
  let primaryFailed = false;
  try {
    const treeReap = seam.abnormal && seam.pid !== undefined && seam.pid > 1;
    const hasRoots = seam.roots.some((root) => root.pid > 1);
    if (treeReap || hasRoots) {
      const processes = hostOs().processes();
      // A failed read authorizes no kill, captured groups included: the
      // settled sweep re-reads strictly and reaps from a verified snapshot.
      if (processes !== undefined) {
        if (treeReap && seam.pid !== undefined) {
          await reapSeamTree(seam.pid, processes, seam.roots, seam.captured);
          await reapSeam(seam.seamId, processes);
        }
        if (hasRoots) await reapAncestryRoots(processes, seam);
      }
    }
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  }
  const tracked = trackedEntryFor(seam.seamId);
  seam.release?.();
  const settled = await reapSeamStraysSettled(
    seam.abnormal ? seam : { ...seam, pid: undefined },
  );
  if (!settled) {
    if (tracked !== undefined) {
      rememberUnresolved(seam.seamId, tracked.dir, seam.pid);
    }
    throw new SeamCleanupUnresolvedError(seam.seamId, tracked?.dir);
  }
  forgetUnresolved(seam.seamId);
  if (primaryFailed) throw primaryError;
}

/** Groups to kill at removal from one verified snapshot, present members only. */
function removalGroups(
  processes: readonly OsProcess[],
  removed: readonly SeamEntry[],
  unresolved: ReturnType<typeof unresolvedForDir>,
): Set<number> {
  const groups = strayGroups(processes);
  for (const entry of removed) {
    for (const group of treeGroupsFor(entry.pgid, processes)) {
      groups.add(group);
    }
  }
  for (const [seamId] of unresolved) {
    // a recorded pgid is never walked after a failed snapshot — it may name a
    // replacement group; only marker-proven groups from this verified snapshot
    // are reaped for an unresolved seam.
    for (const group of markedGroups(
      processes,
      currentLaunchId(),
      (id) => id === seamId,
    )) {
      groups.add(group);
    }
  }
  const present = new Set(processes.map((proc) => proc.pgid));
  for (const group of groups) {
    if (!present.has(group)) groups.delete(group);
  }
  return groups;
}

/**
 * Kills process groups of seams registered under `dir` (and descendant trees)
 * plus other marked strays. Untracked+unrecorded returns without a snapshot.
 * A recorded failure surfaces even when untracked: a verified snapshot reaps
 * and clears, an unavailable one throws `SeamCleanupUnresolvedError`.
 * Removal calls this before deleting the directory; the factory's own group is never a target.
 */
export async function reapGateProcesses(dir: string): Promise<void> {
  const key = dirKey(dir);
  const unresolved = unresolvedForDir(key);
  const removed = takeTrackedUnder(key);
  if (removed.length === 0 && unresolved.length === 0) return;

  const processes = hostOs().processes();
  if (processes === undefined) {
    recordUnresolved(removed, key);
    const seamId = unresolved[0]?.[0] ?? removed[0]?.seamId ?? "unknown";
    throw new SeamCleanupUnresolvedError(seamId, key);
  }
  await terminateGroups(removalGroups(processes, removed, unresolved));
  for (const [seamId] of unresolved) forgetUnresolved(seamId);
}
