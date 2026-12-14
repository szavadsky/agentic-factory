/**
 * Ownership for the tests gate runner's spawned Bun trees. A live leader is
 * signalled only while its captured start token still matches; exit retires
 * that claim immediately, not on stream close. Surviving workers are reaped
 * by proven membership (the spawn's POSIX group or a snapshot's Windows start
 * times bounded by the root's spawn/exit window), never by the exited pid, and
 * cleanup settles before the caller starts a retry or releases a slot.
 */

import { hostOs } from "../src/core/os/index.js";
import type { OsProcess } from "../src/core/os/types.js";
import { liveTrackedPgids } from "../src/core/seam-registry.js";
import { treeGroupsFor } from "../src/core/seam-processes.js";
import { reusedRootPids, seamTreeMembers } from "../src/core/seam-tree.js";
import {
  maySignalClaim,
  registerChildGroup,
  unregisterChildGroup,
} from "../src/core/shutdown.js";
import type { ChildGroupClaim, SeamRoot } from "../src/core/types.js";

/** Longest cleanup waits for proven-owned survivors to disappear. */
const REAP_DEADLINE_MS = 5_000;

/** Poll step between fresh snapshots while reaping. */
const REAP_POLL_MS = 25;

/** The live child handle used only when no start token was available. */
export interface LiveHandle {
  kill(signal: NodeJS.Signals): unknown;
}

interface OwnedTarget {
  pgid: number;
  /** Epoch ms from the snapshot that proved this member; absent for a POSIX group. */
  startedAt?: number;
}

type LeaderOccupancy = "gone" | "ours" | "reused" | "unknown";

interface OwnershipSnapshot {
  occupancy: LeaderOccupancy;
  reused: Set<number>;
  spared: Set<number>;
  present: Set<number>;
}

/** Pids in `rootPid`'s descendant subtree, including the root itself. */
function subtreePids(
  processes: readonly OsProcess[],
  rootPid: number,
): Set<number> {
  const childrenByPpid = new Map<number, number[]>();
  for (const proc of processes) {
    const children = childrenByPpid.get(proc.ppid) ?? [];
    children.push(proc.pid);
    childrenByPpid.set(proc.ppid, children);
  }
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    if (parent === undefined) continue;
    for (const child of childrenByPpid.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return seen;
}

/** Whether the snapshot's occupant of the leader pid is still the spawned run. */
function leaderOccupancy(
  root: SeamRoot,
  processes: readonly OsProcess[],
  leaderToken: string | undefined,
): LeaderOccupancy {
  const occupant = processes.find((proc) => proc.pid === root.pid);
  if (occupant === undefined) return "gone";
  if (occupant.startedAt !== undefined) {
    return occupant.startedAt < root.spawnedAt ||
      occupant.startedAt > root.endedAt
      ? "reused"
      : "ours";
  }
  if (leaderToken === undefined) return "unknown";
  const token = hostOs().processStartTime(root.pid);
  if (token === undefined) return "unknown";
  return token === leaderToken ? "ours" : "reused";
}

/** Reuser, self and present set facts the target collectors share. */
function ownershipSnapshot(
  root: SeamRoot,
  processes: readonly OsProcess[],
  leaderToken: string | undefined,
): OwnershipSnapshot {
  const occupancy = leaderOccupancy(root, processes, leaderToken);
  const reused = new Set(reusedRootPids(processes, [root]));
  // A reuser proven only by token cannot have kept the spawn group alive.
  if (occupancy === "reused" && !reused.has(root.pid)) {
    for (const pid of subtreePids(processes, root.pid)) reused.add(pid);
  }
  const spared = new Set<number>([process.pid]);
  const own = processes.find((proc) => proc.pid === process.pid);
  if (own !== undefined) spared.add(own.pgid);
  for (const group of liveTrackedPgids()) spared.add(group);
  return {
    occupancy,
    reused,
    spared,
    present: new Set(processes.map((proc) => proc.pgid)),
  };
}

/** Adds the spawn's still-present process groups (POSIX group cleanup). */
function addGroupTargets(
  root: SeamRoot,
  processes: readonly OsProcess[],
  snapshot: OwnershipSnapshot,
  targets: Map<number, number | undefined>,
): void {
  for (const group of treeGroupsFor(root.pid, processes, snapshot.reused)) {
    if (!snapshot.present.has(group) || snapshot.spared.has(group)) continue;
    const leader = processes.find((proc) => proc.pid === group);
    targets.set(group, leader?.startedAt);
  }
}

/** Adds snapshot-proven descendants of the root (Windows start-time window). */
function addMemberTargets(
  root: SeamRoot,
  processes: readonly OsProcess[],
  snapshot: OwnershipSnapshot,
  targets: Map<number, number | undefined>,
): void {
  for (const pid of seamTreeMembers(processes, [root], snapshot.spared)) {
    const proc = processes.find((candidate) => candidate.pid === pid);
    if (proc === undefined || proc.startedAt === undefined) continue;
    const group = proc.pgid;
    if (group <= 1 || snapshot.spared.has(pid) || snapshot.spared.has(group)) {
      continue;
    }
    if (snapshot.reused.has(pid) || snapshot.reused.has(group)) continue;
    if (targets.get(group) === undefined) targets.set(group, proc.startedAt);
  }
}

/**
 * Groups/processes owned by the ended run in one snapshot, or the reason one
 * cannot be proven. A POSIX-shaped snapshot proves surviving workers by the
 * spawn's group membership; a Windows-shaped snapshot proves each member by a
 * start time inside the root's spawn/exit window, sparing a reuser of the
 * retired leader pid and its descendants.
 */
function ownedTargets(
  root: SeamRoot,
  processes: readonly OsProcess[],
  leaderToken: string | undefined,
): OwnedTarget[] | string {
  const snapshot = ownershipSnapshot(root, processes, leaderToken);
  const targets = new Map<number, number | undefined>();
  addGroupTargets(root, processes, snapshot, targets);
  addMemberTargets(root, processes, snapshot, targets);
  if (targets.size === 0) return [];
  if (snapshot.occupancy === "unknown") {
    return `cannot prove the process on leader pid ${root.pid} is not a reuser`;
  }
  return Array.from(targets, ([pgid, startedAt]) =>
    startedAt === undefined ? { pgid } : { pgid, startedAt },
  );
}

/** A spawned leader and the workers it owns until reaped. */
export class OwnedRun {
  private readonly claim: ChildGroupClaim | undefined;
  private readonly leaderToken: string | undefined;
  private readonly handle: LiveHandle;
  private retiredAt: number | undefined;
  private reaping: Promise<void> | undefined;

  constructor(
    readonly pid: number,
    readonly spawnedAt: number,
    handle: LiveHandle,
  ) {
    this.handle = handle;
    this.claim = pid > 0 ? registerChildGroup(pid) : undefined;
    this.leaderToken = this.claim?.token;
  }

  /** Retires leader ownership on observed exit; idempotent. */
  retire(endedAt = Date.now()): void {
    if (this.retiredAt !== undefined) return;
    this.retiredAt = endedAt;
    unregisterChildGroup(this.claim);
  }

  /**
   * Signals the live tree while the leader is still owned. An observed exit
   * retires the claim, so no interrupt between exit and close can target it;
   * a missing token falls back to the live handle, never a numeric group kill.
   */
  signal(signal: NodeJS.Signals): void {
    if (this.retiredAt !== undefined) return;
    if (this.claim !== undefined && this.claim.token !== undefined) {
      if (!maySignalClaim(this.claim)) return;
      hostOs().killGroup(this.claim.pid, signal);
      return;
    }
    try {
      this.handle.kill(signal);
    } catch {
      // The live handle is already gone, which is the outcome the caller wants.
    }
  }

  /** Reaps surviving owned workers and settles once they are gone. */
  reap(): Promise<void> {
    if (this.retiredAt === undefined) {
      throw new Error("reap requires the leader's observed exit");
    }
    const endedAt = this.retiredAt;
    this.reaping ??= this.reapOwnedWorkers({
      pid: this.pid,
      spawnedAt: this.spawnedAt,
      endedAt,
    });
    return this.reaping;
  }

  private async reapOwnedWorkers(root: SeamRoot): Promise<void> {
    const deadline = Date.now() + REAP_DEADLINE_MS;
    for (;;) {
      const processes = hostOs().processes();
      if (processes === undefined) {
        throw new Error(
          `unresolved worker cleanup for pid ${root.pid}: process table unavailable`,
        );
      }
      const selected = ownedTargets(root, processes, this.leaderToken);
      if (typeof selected === "string") {
        throw new Error(
          `unresolved worker cleanup for pid ${root.pid}: ${selected}`,
        );
      }
      if (selected.length === 0) return;
      for (const target of selected) {
        if (
          target.startedAt === undefined &&
          !hostOs().isGroupAlive(target.pgid)
        ) {
          continue;
        }
        hostOs().killGroup(target.pgid, "SIGKILL");
      }
      if (Date.now() >= deadline) {
        const survivors = selected.map((target) => target.pgid).join(", ");
        throw new Error(
          `unresolved worker cleanup for pid ${root.pid}: surviving ${survivors}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
    }
  }
}
