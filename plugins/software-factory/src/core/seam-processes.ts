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
import { markedGroups, ownPgid, treeGroupsFor } from "./seam-groups.js";
import { terminateSeamJob } from "./seam-job.js";
import {
  currentLaunchId,
  seamInScope,
  seamIsLive,
  seamParent,
} from "./seam-marker.js";
import {
  addCapturedProofTargets,
  addFreshTargets,
  flattenTargets,
  indexCapturedProofs,
  mergeCapturedProofs,
  proofState,
  terminateCapturedGroups,
  unprovenExclusions,
} from "./seam-proof.js";
import {
  forgetUnresolved,
  jobBlocker,
  LaunchTakeoverUnresolvedError,
  liveSeamIds,
  liveTrackedPgids,
  rememberUnresolved,
  SeamCleanupUnresolvedError,
  survivorBlocker,
  TABLE_UNAVAILABLE,
  trackedEntryFor,
  trackSeamGroup,
  unprovenBlocker,
} from "./seam-registry.js";
import { REAP_SETTLE_MS, reapGateProcesses } from "./seam-removal.js";
import {
  occupantStartedAfter,
  reusedRootPids,
  seamTreeMembers,
} from "./seam-tree.js";
import type { CapturedGroup, EndedSeam, SeamRoot } from "./types.js";

export { captureSeamTree } from "./seam-capture.js";
export {
  REAP_SETTLE_MS,
  reapGateProcesses,
  SeamCleanupUnresolvedError,
  seamTreeMembers,
  trackSeamGroup,
  treeGroupsFor,
};

/** Poll step between fresh snapshots while a reaped leader is still alive. */
const REAP_SETTLE_POLL_MS = 25;

/** One marked reap: the groups left unproven and the captured proof. */
interface ReapStep {
  readonly unproven: readonly number[];
  readonly captured: readonly CapturedGroup[];
}

/** Final verdict of a settling loop, with its carried captured proof. */
interface Settlement {
  /** What kept the seam unresolved; absent after a verified clean snapshot. */
  readonly blocker?: string;
  readonly captured: readonly CapturedGroup[];
}

/** Reaps snapshot-proved marked groups, reporting missing proof. */
async function terminateMarked(
  processes: readonly OsProcess[],
  pgids: Iterable<number>,
  captured?: readonly CapturedGroup[],
): Promise<ReapStep> {
  const index = indexCapturedProofs(processes, captured);
  const excluded = unprovenExclusions(processes, index);
  const targets = new Map<number, CapturedGroup[]>();
  addFreshTargets(targets, processes, pgids, index, {
    ownPgid: ownPgid(processes),
    excluded,
    marked: true,
  });
  const groups = flattenTargets(targets);
  const result = await terminateCapturedGroups(groups);
  return {
    unproven: result.unproven,
    captured: mergeCapturedProofs(captured ?? [], groups),
  };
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
    (seamId) => !seamIsLive(seamId, live),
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
  const groups = markedGroups(processes, currentLaunchId(), (id) =>
    seamInScope(id, seamId),
  );
  const result = await terminateMarked(processes, groups);
  if (result.unproven.length > 0)
    throw new SeamCleanupUnresolvedError(seamId, undefined, [
      unprovenBlocker(result.unproven),
    ]);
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
  if (result.unproven.length > 0)
    throw new LaunchTakeoverUnresolvedError(launchId);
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
): Promise<CapturedGroup[]> {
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
  const groups = flattenTargets(targets);
  await terminateCapturedGroups(groups);
  return mergeCapturedProofs(captured, groups);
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
): Promise<CapturedGroup[]> {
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
  const groups = flattenTargets(targets);
  await terminateCapturedGroups(groups);
  return mergeCapturedProofs(seam.captured ?? [], groups);
}

/**
 * Selector for stray markers in a settle snapshot: a nested seam's scope is
 * only itself and its descendants; a top-level seam sweeps launch markers
 * no live seam covers.
 */
function straySelector(
  seam: EndedSeam,
  live: ReturnType<typeof liveSeamIds>,
): (seamId: string) => boolean {
  if (seamParent(seam.seamId)) {
    return (seamId) => seamInScope(seamId, seam.seamId);
  }
  return (seamId) => !seamIsLive(seamId, live);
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
    straySelector(seam, live),
  );
  addFreshTargets(targets, processes, strays, index, {
    ownPgid: owner,
    excluded,
    marked: true,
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

/** The seam's leader pid while this snapshot's occupant is still that leader. */
function presentLeader(
  processes: readonly OsProcess[],
  seam: EndedSeam,
  index: ReturnType<typeof indexCapturedProofs>,
): number | undefined {
  const leaderPid = seam.pid;
  if (leaderPid === undefined || leaderPid <= 1) return undefined;
  if (!processes.some((proc) => proc.pid === leaderPid)) return undefined;
  const proofs = index.byPgid.get(leaderPid);
  if (proofs !== undefined) {
    return proofState(proofs, leaderPid, processes) === "owned"
      ? leaderPid
      : undefined;
  }
  const root = seam.roots.find((candidate) => candidate.pid === leaderPid);
  return occupantStartedAfter(processes, leaderPid, root?.endedAt)
    ? undefined
    : leaderPid;
}

/**
 * Reaps strays after a seam ends, settling the process table: each iteration
 * takes a fresh snapshot, kills the stray groups plus the ending seam's leader
 * tree plus ancestry roots and captured groups, and repeats until a snapshot
 * finds nothing left to kill. Returns only once a fresh snapshot finds no
 * targets and no leader present, polling while the leader is alive but no
 * group is targeted. After signalling, always loops to a fresh snapshot; the
 * deadline never clears a settlement on its own.
 *
 * Returns a `blocker` together with the captured proofs carried so far
 * when a snapshot is unavailable or a live group's ownership cannot be
 * proved (never reads as clean), when a fresh snapshot at or past the settle
 * deadline still has targets or a present leader (deadline survivors or
 * unproven groups), and no blocker only once a verified fresh snapshot
 * settles clean. The returned captured proofs preserve the identities
 * observed for every targeted group so callers can carry them across an
 * unresolved cleanup.
 */
async function reapSeamStraysSettled(
  seam: EndedSeam,
  initialCaptured: readonly CapturedGroup[],
): Promise<Settlement> {
  const deadline = Date.now() + REAP_SETTLE_MS;
  let captured = mergeCapturedProofs([], initialCaptured);
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined)
      return { blocker: TABLE_UNAVAILABLE, captured };
    const index = indexCapturedProofs(processes, captured);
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
    const leader = presentLeader(processes, seam, index);
    const remaining = new Set(targets.keys());
    if (remaining.size === 0 && leader !== undefined) remaining.add(leader);
    if (remaining.size === 0) return { captured };
    const targetProofs = flattenTargets(targets);
    captured = mergeCapturedProofs(captured, targetProofs);
    if (Date.now() >= deadline)
      return { blocker: survivorBlocker(remaining, REAP_SETTLE_MS), captured };
    if (targetProofs.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, REAP_SETTLE_POLL_MS));
      continue;
    }
    const { unproven } = await terminateCapturedGroups(targetProofs);
    if (unproven.length > 0)
      return { blocker: unprovenBlocker(unproven), captured };
  }
}

/**
 * Runs the seam-end sequence in order: on an abnormal end with a live leader
 * pid, kills the captured/descendant tree and any marked members of `seamId`;
 * the ancestry reap runs at every end, normal included. Then always releases
 * the seam's live tracking (so lingering members are not self-exempted) and
 * sweeps any remaining strays on a settling loop of fresh snapshots, so a
 * stray spawned by a dying member's TERM trap (born after the first
 * snapshot) is caught by a later one. After the snapshot settle, the seam's
 * job ends; it kills members no snapshot linked, e.g. descendants of an
 * exited intermediate. One verified snapshot feeds the first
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
export async function endSeam(seam: EndedSeam): Promise<void> {
  let primaryError: unknown;
  let primaryFailed = false;
  let captured: readonly CapturedGroup[] = seam.captured ?? [];
  try {
    captured = await reapPrimarySeams(seam);
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  }
  const tracked = trackedEntryFor(seam.seamId);
  seam.release?.();
  const settled = await reapSeamStraysSettled(
    seam.abnormal ? seam : { ...seam, pid: undefined },
    captured,
  );
  const jobFailure = await terminateSeamJob(seam.seamId);
  const blockers: string[] = [];
  if (settled.blocker !== undefined) blockers.push(settled.blocker);
  if (jobFailure !== undefined) blockers.push(jobBlocker(jobFailure));
  if (blockers.length > 0) {
    if (tracked !== undefined) {
      rememberUnresolved(seam.seamId, tracked.dir, seam.pid, settled.captured);
    }
    throw new SeamCleanupUnresolvedError(seam.seamId, tracked?.dir, blockers);
  }
  forgetUnresolved(seam.seamId);
  if (primaryFailed) throw primaryError;
}

/**
 * The first tree, marked and ancestry reap over one snapshot. Returns every
 * proof it captured: the settling loop judges each of those groups again, so
 * a group unproven here decides nothing on its own.
 */
async function reapPrimarySeams(
  seam: EndedSeam,
): Promise<readonly CapturedGroup[]> {
  let captured: readonly CapturedGroup[] = seam.captured ?? [];
  const treeReap = seam.abnormal && seam.pid !== undefined && seam.pid > 1;
  const hasRoots = seam.roots.some((root) => root.pid > 1);
  if (!treeReap && !hasRoots) return captured;
  const processes = hostOs().processes();
  if (processes === undefined) return captured;
  if (treeReap && seam.pid !== undefined) {
    captured = await reapSeamTree(seam.pid, processes, seam.roots, captured);
    const marked = await terminateMarked(
      processes,
      markedGroups(processes, currentLaunchId(), (id) =>
        seamInScope(id, seam.seamId),
      ),
      captured,
    );
    captured = mergeCapturedProofs(captured, marked.captured);
  }
  if (hasRoots) {
    captured = mergeCapturedProofs(
      captured,
      await reapAncestryRoots(processes, seam),
    );
  }
  return captured;
}
