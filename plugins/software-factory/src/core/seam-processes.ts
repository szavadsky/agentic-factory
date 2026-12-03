/**
 * Process-seam registry and stray reaper. A seam (gate or harness turn) runs
 * detached in its own process group inside a directory; when a seam ends, any
 * surviving groups under that directory with no live tracked ancestor along
 * their `ppid` chain are reaped. The factory's own process group is never a
 * target.
 */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "./fs.js";
import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";

/** Grace between SIGTERM and SIGKILL on a reaped group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd group to exit within the grace. */
const REAP_POLL_MS = 20;

interface SeamEntry {
  dir: string;
  pgid: number;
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
 * Registers a live seam's process group under `dir`. Returns an idempotent
 * release callback that removes this registration when the seam ends.
 */
export function trackSeamGroup(dir: string, pgid: number): () => void {
  if (pgid <= 1) return () => {};
  const entry: SeamEntry = { dir: dirKey(dir), pgid };
  activeSeams.add(entry);
  return () => {
    activeSeams.delete(entry);
  };
}

/** True when `cwd` is `root` or below it. */
function below(cwd: string, root: string): boolean {
  if (cwd === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return cwd.startsWith(prefix);
}

/** Resolves the path and realpath roots to match against process cwds. */
function worktreeRoots(dir: string): string[] {
  const absolute = path.resolve(dir);
  const roots = [absolute];
  try {
    const real = fs.realpathSync(absolute);
    if (real !== absolute) roots.push(real);
  } catch {
    // The directory is already gone; only the resolved path can match.
  }
  return roots;
}

/** All currently tracked process group IDs across all live seams. */
function liveTrackedPgids(): Set<number> {
  const pgids = new Set<number>();
  for (const entry of activeSeams) pgids.add(entry.pgid);
  return pgids;
}

/**
 * True when `entry` or any ancestor along its `ppid` chain belongs to a live
 * tracked seam group.
 */
function hasLiveTrackedAncestor(
  entry: OsProcess,
  byPid: ReadonlyMap<number, OsProcess>,
  trackedPgids: ReadonlySet<number>,
): boolean {
  const visited = new Set<number>();
  let cursor: OsProcess | undefined = entry;
  while (cursor !== undefined) {
    if (trackedPgids.has(cursor.pgid)) return true;
    if (visited.has(cursor.pid)) return false;
    visited.add(cursor.pid);
    if (cursor.pid === process.pid || cursor.ppid <= 1) return false;
    cursor = byPid.get(cursor.ppid);
  }
  return false;
}

/**
 * Groups with a live process whose cwd is under `dir` and no live tracked
 * ancestor along any member's `ppid` chain. The factory's own group is never
 * targeted.
 */
function strayGroupsUnder(
  dir: string,
  processes: readonly OsProcess[],
): Set<number> {
  const roots = worktreeRoots(dir);
  const tracked = liveTrackedPgids();
  const byPid = new Map<number, OsProcess>();
  for (const proc of processes) byPid.set(proc.pid, proc);

  const ownPgid = byPid.get(process.pid)?.pgid;
  const exempt = new Set<number>(tracked);
  if (ownPgid !== undefined) exempt.add(ownPgid);

  for (const proc of processes) {
    if (proc.pid === process.pid) continue;
    if (hasLiveTrackedAncestor(proc, byPid, tracked)) {
      exempt.add(proc.pgid);
    }
  }

  const targets = new Set<number>();
  for (const proc of processes) {
    if (proc.pid === process.pid) continue;
    if (proc.pgid <= 1 || exempt.has(proc.pgid)) continue;
    const cwd = proc.cwd;
    if (cwd !== undefined && roots.some((root) => below(cwd, root))) {
      targets.add(proc.pgid);
    }
  }
  return targets;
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
 * Kills every group with a member whose cwd is under `dir` and no live
 * tracked ancestor along the `ppid` chain. The factory's own group is never a
 * target.
 */
export async function reapSeamStrays(dir: string): Promise<void> {
  const groups = strayGroupsUnder(dir, hostOs().processes());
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
export async function reapSeamTree(
  pgid: number,
  captured: readonly number[] = [],
): Promise<void> {
  const processes = hostOs().processes();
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
 * Kills every process group working inside `dir`: the groups registered under
 * `dir` (and their descendant trees), plus any remaining stray groups under
 * `dir`. Removal calls this before deleting the directory; the factory's own
 * group is never a target.
 */
export async function reapGateProcesses(dir: string): Promise<void> {
  const key = dirKey(dir);
  const removed: SeamEntry[] = [];
  for (const entry of activeSeams) {
    if (entry.dir === key) removed.push(entry);
  }
  for (const entry of removed) activeSeams.delete(entry);

  const processes = hostOs().processes();
  const groups = new Set<number>();
  for (const entry of removed) {
    for (const group of treeGroupsFor(entry.pgid, processes)) {
      groups.add(group);
    }
  }
  for (const group of strayGroupsUnder(dir, processes)) {
    groups.add(group);
  }
  await terminateGroups(groups);
}
