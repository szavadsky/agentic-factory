/**
 * Process-seam registry and stray reaper. A seam (gate or harness turn) runs
 * detached in its own process group; every process it starts inherits the
 * `FACTORY_SEAM=<launchId>:<seamId>` marker, so a seam's members are found by
 * marker wherever they `cd` or `setsid` to. Unmarked processes — the factory's
 * own helpers, or children that scrubbed their env — are never targets, and
 * neither is the factory's own process group.
 */

import path from "node:path";
import { canonicalPath } from "./fs.js";
import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";
import { currentLaunchId, parseSeamMarker } from "./seam-marker.js";
import type { EndedSeam } from "./types.js";

/** Grace between SIGTERM and SIGKILL on a reaped group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd group to exit within the grace. */
const REAP_POLL_MS = 20;

/** Longest the settled stray sweep keeps re-snapshotting after a seam ends. */
const REAP_SETTLE_MS = 2_000;

/** Poll step between fresh snapshots while a reaped leader is still alive. */
const REAP_SETTLE_POLL_MS = 25;

interface SeamEntry {
  dir: string;
  pgid: number;
  seamId: string;
}

/** Live tracked seam groups; each entry is uniquely identified by reference. */
const activeSeams = new Set<SeamEntry>();

/** Resolves a directory key consistently across symlinks and missing paths. */
function dirKey(dir: string): string {
  try {
    return canonicalPath(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Registers a live seam's process group under `dir`; `seamId` is the id its
 * children's marker carries. Returns an idempotent release callback that
 * removes this registration when the seam ends.
 */
export function trackSeamGroup(
  dir: string,
  pgid: number,
  seamId: string,
): () => void {
  if (pgid <= 1) return () => {};
  const entry: SeamEntry = { dir: dirKey(dir), pgid, seamId };
  activeSeams.add(entry);
  return () => {
    activeSeams.delete(entry);
  };
}

/** All currently tracked process group IDs across all live seams. */
function liveTrackedPgids(): Set<number> {
  const pgids = new Set<number>();
  for (const entry of activeSeams) pgids.add(entry.pgid);
  return pgids;
}

/** Seam ids of all live tracked seams. */
function liveSeamIds(): Set<string> {
  const ids = new Set<string>();
  for (const entry of activeSeams) ids.add(entry.seamId);
  return ids;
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

/** Whether a candidate group may be targeted by `treeGroupsFor`. */
function isTargetGroup(
  group: number,
  ownPgid: number | undefined,
  otherTracked: ReadonlySet<number>,
): boolean {
  return group > 1 && group !== ownPgid && !otherTracked.has(group);
}

/**
 * Process groups in the tree rooted at `pgid` (including re-grouped
 * descendants), excluding init, the factory's own group, and any other live
 * tracked seam group.
 */
function treeGroupsFor(
  pgid: number,
  processes: readonly OsProcess[],
): Set<number> {
  if (pgid <= 1) return new Set();
  const { byPid, childrenByPpid } = indexProcesses(processes);
  const ownPgid = byPid.get(process.pid)?.pgid;
  const otherTracked = liveTrackedPgids();
  otherTracked.delete(pgid);

  const visited = new Set<number>();
  const queue = processes.filter((proc) => {
    if (proc.pid === process.pid) return false;
    if (proc.pid !== pgid && proc.pgid !== pgid) return false;
    visited.add(proc.pid);
    return true;
  });

  const groups = new Set<number>();
  if (isTargetGroup(pgid, ownPgid, otherTracked)) groups.add(pgid);

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (current === undefined) continue;
    if (isTargetGroup(current.pgid, ownPgid, otherTracked)) {
      groups.add(current.pgid);
    }
    for (const child of childrenByPpid.get(current.pid) ?? []) {
      if (child.pid === process.pid || visited.has(child.pid)) continue;
      if (otherTracked.has(child.pgid)) continue;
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
 * factory's own group are never targets.
 */
export async function reapSeamStrays(
  processes: readonly OsProcess[] = hostOs().processes(),
): Promise<void> {
  await terminateGroups(strayGroups(processes));
}

/**
 * Kills every group with a member carrying `seamId`'s marker of this launch,
 * wherever its cwd is.
 */
export async function reapSeam(
  seamId: string,
  processes: readonly OsProcess[] = hostOs().processes(),
): Promise<void> {
  const groups = markedGroups(
    processes,
    currentLaunchId(),
    (id) => id === seamId,
  );
  await terminateGroups(groups);
}

/**
 * Kills every group with a member marked with `launchId`, any seam. A takeover
 * calls this with the dead launch's id.
 */
export async function reapLaunchProcesses(launchId: string): Promise<void> {
  const groups = markedGroups(hostOs().processes(), launchId, () => true);
  await terminateGroups(groups);
}

/**
 * Snapshots all process groups currently in `pgid`'s tree (including
 * re-grouped descendants), excluding init, the factory's own group, and other
 * live tracked seam groups. Call before terminating `pgid` so reparented
 * descendants remain identifiable even if the leader exits immediately.
 */
export function captureSeamTree(pgid: number): number[] {
  return Array.from(treeGroupsFor(pgid, hostOs().processes()));
}

/**
 * Kills the ending seam's whole process tree (re-grouped descendants included),
 * merging any `captured` groups snapshotted before the leader was signalled,
 * and sparing the factory's own group and any other live tracked seam groups.
 */
async function reapSeamTree(
  pgid: number,
  processes: readonly OsProcess[],
  captured: readonly number[] = [],
): Promise<void> {
  const groups = treeGroupsFor(pgid, processes);
  if (captured.length > 0) {
    const ownPgid = processes.find((proc) => proc.pid === process.pid)?.pgid;
    const otherTracked = liveTrackedPgids();
    otherTracked.delete(pgid);
    for (const candidate of captured) {
      if (isTargetGroup(candidate, ownPgid, otherTracked)) {
        groups.add(candidate);
      }
      for (const descendant of treeGroupsFor(candidate, processes)) {
        if (!otherTracked.has(descendant)) groups.add(descendant);
      }
    }
  }
  await terminateGroups(groups);
}

/**
 * Groups to kill in a settle snapshot: the strays plus the leader's tree,
 * keeping only pgids that still have a member in the snapshot.
 */
function settleGroups(
  processes: readonly OsProcess[],
  leaderPid: number | undefined,
): Set<number> {
  const groups = strayGroups(processes);
  if (leaderPid !== undefined && leaderPid > 1) {
    for (const group of treeGroupsFor(leaderPid, processes)) {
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

/** Whether the ending seam's leader still has a process in this snapshot. */
function leaderPresent(
  processes: readonly OsProcess[],
  leaderPid: number | undefined,
): boolean {
  if (leaderPid === undefined || leaderPid <= 1) return false;
  return processes.some((proc) => proc.pid === leaderPid);
}

/**
 * Reaps strays after a seam ends, settling the process table: each iteration
 * takes a fresh snapshot, kills the stray groups plus the ending seam's leader
 * tree, and repeats until a snapshot finds nothing left to kill. Returns once
 * the leader is absent from a clean snapshot or the settle deadline passes,
 * polling while the leader is still alive.
 */
async function reapSeamStraysSettled(seam: EndedSeam): Promise<void> {
  const deadline = Date.now() + REAP_SETTLE_MS;
  for (;;) {
    const processes = hostOs().processes();
    const groups = settleGroups(processes, seam.pid);
    if (groups.size > 0) {
      await terminateGroups(groups);
      if (Date.now() >= deadline) return;
      continue;
    }
    if (!leaderPresent(processes, seam.pid) || Date.now() >= deadline) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, REAP_SETTLE_POLL_MS));
  }
}

/**
 * Runs the seam-end sequence in order: on an abnormal end with a live leader
 * pid, kills the captured/descendant tree and any marked members of `seamId`,
 * then always releases the seam's live tracking (so lingering members are not
 * self-exempted) and sweeps any remaining strays. An abnormal end sweeps on a
 * settling loop including the leader tree; a normal end sweeps strays only,
 * also on the settling loop, so a stray spawned by a dying member's TERM trap
 * (born after the first snapshot) is caught by a later one.
 */
export async function endSeam(seam: EndedSeam): Promise<void> {
  try {
    if (seam.abnormal && seam.pid !== undefined && seam.pid > 1) {
      const processes = hostOs().processes();
      await reapSeamTree(seam.pid, processes, seam.captured);
      await reapSeam(seam.seamId, processes);
    }
  } finally {
    seam.release?.();
    await reapSeamStraysSettled(
      seam.abnormal ? seam : { ...seam, pid: undefined },
    );
  }
}

/**
 * Kills the process groups of the seams registered under `dir` (and their
 * descendant trees), plus any other marked stray of this launch. When no seam
 * is registered under `dir` it returns without taking a process snapshot:
 * every ended seam already swept its strays settled at `endSeam`, and a merely
 * untracked dir has no tracked tree to kill. Removal calls this before
 * deleting the directory; the factory's own group is never a target.
 */
export async function reapGateProcesses(dir: string): Promise<void> {
  const key = dirKey(dir);
  const removed: SeamEntry[] = [];
  for (const entry of activeSeams) {
    if (entry.dir === key) removed.push(entry);
  }
  if (removed.length === 0) return;
  for (const entry of removed) activeSeams.delete(entry);

  const processes = hostOs().processes();
  const groups = strayGroups(processes);
  for (const entry of removed) {
    for (const group of treeGroupsFor(entry.pgid, processes)) {
      groups.add(group);
    }
  }
  await terminateGroups(groups);
}
