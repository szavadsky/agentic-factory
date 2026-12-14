/**
 * The ancestry walk over one process-table snapshot: which live processes
 * belong to the ended seam's roots, by `ppid` and start-time window. Pure —
 * callers pass the table, the roots and the spared set.
 */

import type { OsProcess } from "./os/types.js";
import type { SeamRoot } from "./types.js";

/** Whether `spared` covers this node by pid or by process group. */
function isSparedNode(proc: OsProcess, spared: ReadonlySet<number>): boolean {
  return spared.has(proc.pid) || spared.has(proc.pgid);
}

/**
 * Whether a direct child of `root` seeds the walk: started inside the
 * root's `[spawnedAt, endedAt]` window and before any live occupant of the
 * root pid. The walk runs after the root's observed exit, so a live
 * occupant is a pid reuser and children starting at or after it are its own.
 */
function isSeed(
  child: OsProcess,
  root: SeamRoot,
  occupantStartedAt: number | undefined,
  spared: ReadonlySet<number>,
): boolean {
  return (
    !isSparedNode(child, spared) &&
    child.startedAt !== undefined &&
    child.startedAt >= root.spawnedAt &&
    child.startedAt <= root.endedAt &&
    (occupantStartedAt === undefined || child.startedAt < occupantStartedAt)
  );
}

/**
 * Whether a descendant joins the walk: both start times exist and the child
 * started no earlier than its parent. No window upper bound applies below
 * the seed — a member spawning after its root exited is still seam tree.
 */
function admitsDescendant(
  child: OsProcess,
  parentStartedAt: number,
  spared: ReadonlySet<number>,
): boolean {
  return (
    !isSparedNode(child, spared) &&
    child.startedAt !== undefined &&
    child.startedAt >= parentStartedAt
  );
}

/** Seeds and results of one root's walk, sharing the caller's `seen` set. */
function walkRoot(
  childrenByPpid: ReadonlyMap<number, readonly OsProcess[]>,
  root: SeamRoot,
  occupantStartedAt: number | undefined,
  spared: ReadonlySet<number>,
  seen: Set<number>,
  members: Set<number>,
): void {
  const queue = (childrenByPpid.get(root.pid) ?? []).filter((child) => {
    if (seen.has(child.pid)) return false;
    seen.add(child.pid);
    return isSeed(child, root, occupantStartedAt, spared);
  });
  for (const seed of queue) members.add(seed.pid);
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    if (parent?.startedAt === undefined) continue;
    for (const child of childrenByPpid.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (!admitsDescendant(child, parent.startedAt, spared)) continue;
      members.add(child.pid);
      queue.push(child);
    }
  }
}

/**
 * Pids of the seam trees rooted at `roots`.
 *
 * A seed is a live direct child of a root that `isSeed` admits; descent
 * follows `ppid` admitting children that started no earlier than their
 * parent. A spared pid or pgid, a missing `startedAt` (the POSIX-shaped
 * table), or a failed bound blocks that node's whole subtree. Root pids
 * are never members.
 */
export function seamTreeMembers(
  processes: readonly OsProcess[],
  roots: readonly SeamRoot[],
  spared: ReadonlySet<number>,
): number[] {
  const childrenByPpid = new Map<number, OsProcess[]>();
  const startedAtByPid = new Map<number, number>();
  for (const proc of processes) {
    let list = childrenByPpid.get(proc.ppid);
    if (list === undefined) {
      list = [];
      childrenByPpid.set(proc.ppid, list);
    }
    list.push(proc);
    if (proc.startedAt !== undefined) {
      startedAtByPid.set(proc.pid, proc.startedAt);
    }
  }
  const seen = new Set<number>();
  for (const root of roots) {
    if (root.pid > 1) seen.add(root.pid);
  }
  const members = new Set<number>();
  for (const root of roots) {
    if (root.pid <= 1) continue;
    walkRoot(
      childrenByPpid,
      root,
      startedAtByPid.get(root.pid),
      spared,
      seen,
      members,
    );
  }
  return Array.from(members).sort((a, b) => a - b);
}

/** The latest observed exit among the seam's roots. */
export function lastRootExit(roots: readonly SeamRoot[]): number | undefined {
  let last: number | undefined;
  for (const root of roots) {
    if (last === undefined || root.endedAt > last) last = root.endedAt;
  }
  return last;
}

/** Whether this snapshot's occupant of `pid` started after `after`. */
export function occupantStartedAfter(
  processes: readonly OsProcess[],
  pid: number,
  after: number | undefined,
): boolean {
  if (after === undefined) return false;
  const occupant = processes.find((proc) => proc.pid === pid);
  return occupant?.startedAt !== undefined && occupant.startedAt > after;
}

/** Whether `child` provably started before `parent`, so it predates it. */
function predates(child: OsProcess, parent: OsProcess): boolean {
  return (
    child.startedAt !== undefined &&
    parent.startedAt !== undefined &&
    child.startedAt < parent.startedAt
  );
}

/** The snapshot's occupant of `root`'s pid when it started after the root's exit. */
function reuserOccupant(
  byPid: ReadonlyMap<number, OsProcess>,
  root: SeamRoot,
): OsProcess | undefined {
  const occupant = root.pid > 1 ? byPid.get(root.pid) : undefined;
  if (occupant?.startedAt === undefined) return undefined;
  return occupant.startedAt > root.endedAt ? occupant : undefined;
}

/** Pids the snapshot proves belong to a seam root's pid reuser, not the seam. */
export function reusedRootPids(
  processes: readonly OsProcess[],
  roots: readonly SeamRoot[],
): Set<number> {
  const reused = new Set<number>();
  const byPid = new Map<number, OsProcess>();
  const childrenByPpid = new Map<number, OsProcess[]>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    const list = childrenByPpid.get(proc.ppid) ?? [];
    list.push(proc);
    childrenByPpid.set(proc.ppid, list);
  }
  const queue: OsProcess[] = [];
  for (const root of roots) {
    const occupant = reuserOccupant(byPid, root);
    if (occupant === undefined) continue;
    if (reused.has(occupant.pid)) continue;
    reused.add(occupant.pid);
    queue.push(occupant);
  }
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    if (parent === undefined) continue;
    for (const child of childrenByPpid.get(parent.pid) ?? []) {
      if (reused.has(child.pid)) continue;
      if (predates(child, parent)) continue;
      reused.add(child.pid);
      queue.push(child);
    }
  }
  return reused;
}
