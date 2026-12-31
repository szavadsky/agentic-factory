/**
 * Process-group tree membership, marker selection and the factory's own group
 * over one snapshot: which groups belong to the tree rooted at a seam leader
 * and which groups carry a member marked for a launch, excluding init, the
 * factory's own group, other live tracked seam groups and snapshot-proven
 * non-targets.
 */

import type { OsProcess } from "./os/types.js";
import { hostOs } from "./os/index.js";
import { parseSeamMarker } from "./seam-marker.js";
import { liveTrackedPgids } from "./seam-registry.js";
import { predates } from "./seam-tree.js";

/** No snapshot-proven non-target pids; the default for tables without start times. */
const NO_REUSED_PIDS: ReadonlySet<number> = new Set();

/** The factory's own process-group id in the snapshot, if present. */
export function ownPgid(processes: readonly OsProcess[]): number | undefined {
  return processes.find((proc) => proc.pid === process.pid)?.pgid;
}

/**
 * `processes` with the rows of `pgids` read again right before a signal: a
 * host can spend seconds on a snapshot, and a stale row must not vouch for a
 * group whose number was reused meanwhile. A process that exited or was
 * replaced loses its row; one that is alive but unreadable keeps a row
 * without identity, which proves nothing either way.
 */
export function currentRows(
  processes: readonly OsProcess[] | undefined,
  pgids: { has(pgid: number): boolean },
): readonly OsProcess[] | undefined {
  const os = hostOs();
  return processes?.flatMap((proc) => {
    if (proc.startToken === undefined) return [proc];
    if (!pgids.has(proc.pgid) && !pgids.has(proc.pid)) return [proc];
    const token = os.processStartTime(proc.pid);
    if (token === proc.startToken) return [proc];
    if (token !== undefined || !os.isProcessAlive(proc.pid)) return [];
    return [{ ...proc, startToken: undefined }];
  });
}

/**
 * Groups with a member marked for `launchId` whose seam id `pick` accepts.
 * The factory's own group and init are never targeted.
 */
export function markedGroups(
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
  reused: ReadonlySet<number>,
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

/** Whether `child` joins the walk from `parent`. */
function isTreeChild(
  child: OsProcess,
  parent: OsProcess,
  visited: ReadonlySet<number>,
  otherTracked: ReadonlySet<number>,
  reused: ReadonlySet<number>,
): boolean {
  if (child.pid === process.pid || visited.has(child.pid)) return false;
  if (reused.has(child.pid)) return false;
  if (predates(child, parent)) return false;
  return !otherTracked.has(child.pgid);
}

/**
 * Process groups in the tree rooted at `pgid` (including re-grouped
 * descendants), excluding init, the factory's own group, any other live
 * tracked seam group, and the pids `reused` proves are not targets.
 * A row older than its parent is excluded: Windows keeps a dead parent's pid in `ppid`, so a seam leader reusing it would otherwise claim system processes.
 */
export function treeGroupsFor(
  pgid: number,
  processes: readonly OsProcess[],
  reused: ReadonlySet<number> = NO_REUSED_PIDS,
): Set<number> {
  if (pgid <= 1) return new Set();
  const { childrenByPpid } = indexProcesses(processes);
  const factoryPgid = ownPgid(processes);
  const otherTracked = liveTrackedPgids();
  otherTracked.delete(pgid);

  const visited = new Set<number>();
  const queue = processes.filter((proc) => {
    if (!isTreeSeed(proc, pgid, reused)) return false;
    visited.add(proc.pid);
    return true;
  });

  const groups = new Set<number>();
  if (isTargetGroup(pgid, factoryPgid, otherTracked, reused)) {
    groups.add(pgid);
  }

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (current === undefined) continue;
    if (isTargetGroup(current.pgid, factoryPgid, otherTracked, reused)) {
      groups.add(current.pgid);
    }
    for (const child of childrenByPpid.get(current.pid) ?? []) {
      if (!isTreeChild(child, current, visited, otherTracked, reused)) continue;
      visited.add(child.pid);
      queue.push(child);
    }
  }

  return groups;
}
