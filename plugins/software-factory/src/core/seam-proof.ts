/**
 * Snapshot identity proofs for seam process groups: capture the start identity
 * a process table observed, reprove it against a fresh observation before each
 * signal, and select groups whose proofs authorize a reap.
 */

import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";
import { currentRows, treeGroupsFor } from "./seam-groups.js";
import type { CapturedGroup, CapturedGroupIdentity } from "./types.js";

/** Grace between SIGTERM and SIGKILL on a reaped group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd group to exit within the grace. */
const REAP_POLL_MS = 20;

/** No protected groups; the default for selections that filter only targets. */
const NO_GROUPS: ReadonlySet<number> = new Set();

/** One group's ownership state against a snapshot. */
type GroupState = "owned" | "absent" | "replaced" | "missing";

/** Captured snapshot proofs indexed by group and classified once per snapshot. */
interface ProofIndex {
  readonly byPgid: Map<number, CapturedGroup[]>;
  readonly states: Map<number, GroupState>;
}

/** All snapshot processes that belong to `pgid` (its members or its pid). */
function groupMembers(
  processes: readonly OsProcess[],
  pgid: number,
): OsProcess[] {
  return processes.filter((proc) => proc.pgid === pgid || proc.pid === pgid);
}

/** The stable key of one captured identity within its group. */
export function identityKey(identity: CapturedGroupIdentity): string {
  return "startedAt" in identity
    ? `s:${identity.pid}:${identity.startedAt}`
    : `t:${identity.pid}:${identity.token}`;
}

function memberIdentity(
  member: OsProcess,
  readToken: (pid: number) => string | undefined,
): CapturedGroupIdentity | undefined {
  if (member.startedAt !== undefined)
    return { pid: member.pid, startedAt: member.startedAt };
  const token = member.startToken ?? readToken(member.pid);
  return token === undefined ? undefined : { pid: member.pid, token };
}

function collectGroupMembers(
  processes: readonly OsProcess[],
  wanted: ReadonlySet<number>,
): Map<number, OsProcess[]> {
  const members = new Map<number, OsProcess[]>();
  const addMember = (pgid: number, proc: OsProcess): void => {
    const list = members.get(pgid);
    if (list === undefined) members.set(pgid, [proc]);
    else list.push(proc);
  };
  for (const proc of processes) {
    if (wanted.has(proc.pgid)) addMember(proc.pgid, proc);
    if (proc.pid !== proc.pgid && wanted.has(proc.pid)) {
      addMember(proc.pid, proc);
    }
  }
  return members;
}

function memberIdentities(
  members: readonly OsProcess[],
  pgid: number,
  readToken: (pid: number) => string | undefined,
): CapturedGroupIdentity[] {
  const ordered = members
    .slice()
    .sort((a, b) => Number(b.pid === pgid) - Number(a.pid === pgid));
  const identities: CapturedGroupIdentity[] = [];
  const seen = new Set<string>();
  for (const member of ordered) {
    const identity = memberIdentity(member, readToken);
    if (identity === undefined) continue;
    const key = identityKey(identity);
    if (seen.has(key)) continue;
    seen.add(key);
    identities.push(identity);
  }
  return identities;
}

/**
 * Captures the identity proofs one snapshot observed for each group: every
 * group member contributes its start instant or host token, leader first. A
 * group with no readable proof keeps one entry with an absent identity, so
 * callers surface missing proof instead of dropping the group.
 */
export function captureGroupProofs(
  processes: readonly OsProcess[],
  pgids: Iterable<number>,
): CapturedGroup[] {
  const wanted = new Set<number>();
  for (const pgid of pgids) {
    if (pgid > 1) wanted.add(pgid);
  }
  if (wanted.size === 0) return [];
  const members = collectGroupMembers(processes, wanted);
  const tokens = new Map<number, string | undefined>();
  const readToken = (pid: number): string | undefined => {
    if (!tokens.has(pid)) tokens.set(pid, hostOs().processStartTime(pid));
    return tokens.get(pid);
  };
  const groups: CapturedGroup[] = [];
  for (const pgid of wanted) {
    const identities = memberIdentities(
      members.get(pgid) ?? [],
      pgid,
      readToken,
    );
    if (identities.length === 0) {
      groups.push({ pgid, identity: undefined });
      continue;
    }
    for (const identity of identities) groups.push({ pgid, identity });
  }
  return groups;
}

function proofsByPgid(
  groups: Iterable<CapturedGroup>,
): Map<number, CapturedGroup[]> {
  const byPgid = new Map<number, CapturedGroup[]>();
  for (const group of groups) {
    if (group.pgid <= 1) continue;
    const list = byPgid.get(group.pgid);
    if (list === undefined) byPgid.set(group.pgid, [group]);
    else list.push(group);
  }
  return byPgid;
}

function addProofs(
  targets: Map<number, CapturedGroup[]>,
  groups: Iterable<CapturedGroup>,
): void {
  for (const group of groups) {
    if (group.pgid <= 1) continue;
    const list = targets.get(group.pgid);
    if (list === undefined) {
      targets.set(group.pgid, [group]);
      continue;
    }
    const key =
      group.identity === undefined ? "none" : identityKey(group.identity);
    const duplicate = list.some(
      (item) =>
        (item.identity === undefined ? "none" : identityKey(item.identity)) ===
        key,
    );
    if (!duplicate) list.push(group);
  }
}

export function flattenTargets(
  targets: Map<number, CapturedGroup[]>,
): CapturedGroup[] {
  const groups: CapturedGroup[] = [];
  for (const proofs of targets.values()) groups.push(...proofs);
  return groups;
}

/**
 * Merges captured proofs by group and identity, keeping the first proof seen
 * for each identity.
 */
export function mergeCapturedProofs(
  existing: Iterable<CapturedGroup>,
  added: Iterable<CapturedGroup>,
): CapturedGroup[] {
  const targets = new Map<number, CapturedGroup[]>();
  addProofs(targets, existing);
  addProofs(targets, added);
  return flattenTargets(targets);
}

function memberToken(
  member: OsProcess,
  tokens: Map<number, string | undefined>,
): string | undefined {
  if (member.startToken !== undefined) return member.startToken;
  const { pid } = member;
  if (!tokens.has(pid)) tokens.set(pid, hostOs().processStartTime(pid));
  return tokens.get(pid);
}

function identityProof(
  identity: CapturedGroupIdentity,
  members: readonly OsProcess[],
  tokens: Map<number, string | undefined>,
): {
  readonly matched: boolean;
  readonly sawProof: boolean;
  readonly partial: boolean;
} {
  const anchor = members.find((member) => member.pid === identity.pid);
  if ("startedAt" in identity) {
    if (anchor !== undefined) {
      if (anchor.startedAt === undefined) {
        return { matched: false, sawProof: false, partial: true };
      }
      if (anchor.startedAt === identity.startedAt) {
        return { matched: true, sawProof: true, partial: false };
      }
      return { matched: false, sawProof: true, partial: false };
    }
    const sawProof = members.some((member) => member.startedAt !== undefined);
    return { matched: false, sawProof, partial: false };
  }
  if (anchor !== undefined) {
    const token = memberToken(anchor, tokens);
    if (token === undefined) {
      return { matched: false, sawProof: false, partial: true };
    }
    if (token === identity.token) {
      return { matched: true, sawProof: true, partial: false };
    }
    return { matched: false, sawProof: true, partial: false };
  }
  let sawProof = false;
  for (const member of members) {
    if (memberToken(member, tokens) !== undefined) sawProof = true;
  }
  return { matched: false, sawProof, partial: false };
}

/**
 * Whether `proofs` still authorize signaling `pgid` in `processes`:
 * - `owned`: a live member matches one captured identity
 * - `absent`: no process belongs to the group
 * - `replaced`: live members exist but every readable identity differs
 * - `missing`: live members exist and no identity could be verified,
 *   including when a captured anchor is still live but its identity
 *   could not be read (partial), so replacement is not proved
 *
 * `owned` authorizes signalling the whole group, so a reused leader pid
 * joined to a group still anchored by a verified member receives that group
 * signal — per-member exclusion is not available from a group signal and
 * that collateral is accepted.
 */
function classifyGroup(
  proofs: readonly CapturedGroup[],
  pgid: number,
  processes: readonly OsProcess[] | undefined,
  tokens: Map<number, string | undefined> = new Map(),
): GroupState {
  if (processes === undefined) return "missing";
  const members = groupMembers(processes, pgid);
  if (members.length === 0) return "absent";
  let sawProof = false;
  let partial = false;
  for (const proof of proofs) {
    if (proof.identity === undefined) continue;
    const proofResult = identityProof(proof.identity, members, tokens);
    if (proofResult.matched) return "owned";
    if (proofResult.sawProof) sawProof = true;
    if (proofResult.partial) partial = true;
  }
  if (partial) return "missing";
  return sawProof ? "replaced" : "missing";
}

/** Indexes captured proofs and classifies each group against `processes`. */
export function indexCapturedProofs(
  processes: readonly OsProcess[] | undefined,
  captured: readonly CapturedGroup[] | undefined,
): ProofIndex {
  const byPgid = proofsByPgid(captured ?? []);
  const states = new Map<number, GroupState>();
  const tokens = new Map<number, string | undefined>();
  for (const [pgid, proofs] of byPgid) {
    states.set(pgid, classifyGroup(proofs, pgid, processes, tokens));
  }
  return { byPgid, states };
}

/** The proof state of one group against a fresh observation. */
export function proofState(
  proofs: readonly CapturedGroup[],
  pgid: number,
  processes: readonly OsProcess[] | undefined,
): GroupState {
  return classifyGroup(proofs, pgid, processes);
}

function unprovenSeeds(
  processes: readonly OsProcess[],
  index: ProofIndex,
  excluded: Set<number>,
): Set<number> {
  const seedPids = new Set<number>();
  for (const [pgid, state] of index.states) {
    if (state !== "replaced" && state !== "missing") continue;
    excluded.add(pgid);
    for (const member of groupMembers(processes, pgid)) {
      excluded.add(member.pid);
      excluded.add(member.pgid);
      seedPids.add(member.pid);
    }
  }
  return seedPids;
}

function addDescendantExclusions(
  processes: readonly OsProcess[],
  seedPids: ReadonlySet<number>,
  excluded: Set<number>,
): void {
  const childrenByPpid = new Map<number, OsProcess[]>();
  for (const proc of processes) {
    const list = childrenByPpid.get(proc.ppid);
    if (list === undefined) childrenByPpid.set(proc.ppid, [proc]);
    else list.push(proc);
  }
  const queue = processes.filter((proc) => seedPids.has(proc.pid));
  const visited = new Set(queue.map((proc) => proc.pid));
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    if (parent === undefined) continue;
    for (const child of childrenByPpid.get(parent.pid) ?? []) {
      if (visited.has(child.pid)) continue;
      if (
        child.startedAt !== undefined &&
        parent.startedAt !== undefined &&
        child.startedAt < parent.startedAt
      ) {
        continue;
      }
      visited.add(child.pid);
      excluded.add(child.pid);
      excluded.add(child.pgid);
      queue.push(child);
    }
  }
}

/**
 * Pids and groups that fresh snapshots must not authorize: a replaced or
 * unprovable captured group and every descendant it spawned in this snapshot.
 */
export function unprovenExclusions(
  processes: readonly OsProcess[],
  index: ProofIndex,
): Set<number> {
  const excluded = new Set<number>();
  const seedPids = unprovenSeeds(processes, index, excluded);
  if (seedPids.size > 0) addDescendantExclusions(processes, seedPids, excluded);
  return excluded;
}

/**
 * Adds snapshot-proved targets for `pgids`. A group covered by `index` uses
 * its captured proofs instead of the fresh snapshot's, so a replacement that
 * still falls inside the original root window never legitimizes itself.
 */
export function addFreshTargets(
  targets: Map<number, CapturedGroup[]>,
  processes: readonly OsProcess[],
  pgids: Iterable<number>,
  index: ProofIndex,
  options: {
    readonly ownPgid: number | undefined;
    readonly excluded: ReadonlySet<number>;
    readonly protectedGroups?: ReadonlySet<number>;
    /** `pgids` were picked by seam marker, which proves a member no capture knew. */
    readonly marked?: boolean;
  },
): void {
  const protectedGroups = options.protectedGroups ?? NO_GROUPS;
  const fresh: number[] = [];
  for (const pgid of pgids) {
    if (
      pgid <= 1 ||
      pgid === options.ownPgid ||
      protectedGroups.has(pgid) ||
      (options.excluded.has(pgid) && options.marked !== true) ||
      groupMembers(processes, pgid).length === 0
    ) {
      continue;
    }
    const state = index.states.get(pgid);
    if (state === "owned" || state === "missing")
      addProofs(targets, index.byPgid.get(pgid) ?? []);
    else if (state === undefined || options.marked === true) fresh.push(pgid);
  }
  if (fresh.length > 0)
    addProofs(targets, captureGroupProofs(processes, fresh));
}

/**
 * Adds every captured group whose proof still authorizes it, plus the fresh
 * descendant trees of its owned groups. Unprovable captured groups are carried
 * into `targets` so signaling reports them unresolved instead of treating them
 * as clean; replaced and absent groups are skipped.
 */
export function addCapturedProofTargets(
  targets: Map<number, CapturedGroup[]>,
  processes: readonly OsProcess[],
  index: ProofIndex,
  options: {
    readonly ownPgid: number | undefined;
    readonly excluded: ReadonlySet<number>;
    readonly protectedGroups: ReadonlySet<number>;
    readonly reused: ReadonlySet<number>;
    readonly reusedRoot: ReadonlySet<number>;
  },
): void {
  for (const [pgid, proofs] of index.byPgid) {
    const state = index.states.get(pgid);
    if (state !== "owned" && state !== "missing") continue;
    if (
      pgid <= 1 ||
      pgid === options.ownPgid ||
      options.protectedGroups.has(pgid) ||
      options.reusedRoot.has(pgid)
    ) {
      continue;
    }
    addProofs(targets, proofs);
    if (state !== "owned") continue;
    addFreshTargets(
      targets,
      processes,
      treeGroupsFor(pgid, processes, options.reused),
      index,
      {
        ownPgid: options.ownPgid,
        excluded: options.excluded,
        protectedGroups: options.protectedGroups,
      },
    );
  }
}

/**
 * Sends SIGTERM then SIGKILL to captured groups, reproving every group's
 * snapshot identity against a fresh observation before each signal. A group
 * that is absent or replaced is skipped; a live group whose ownership cannot
 * be proved is left alone and reported unproven. A snapshot where a group
 * is `missing` is retried, so a process that exited between the table read and
 * a start-token read is re-observed as `absent` instead of unresolved.
 */
export async function terminateCapturedGroups(
  groups: readonly CapturedGroup[],
): Promise<{ readonly unproven: readonly number[] }> {
  const byPgid = proofsByPgid(groups);
  if (byPgid.size === 0) return { unproven: [] };
  const os = hostOs();
  const statesFor = (list: readonly CapturedGroup[]) => {
    let states = indexCapturedProofs(
      currentRows(os.processes(), byPgid),
      list,
    ).states;
    for (let retries = 2; retries > 0; retries--) {
      if (![...states.values()].includes("missing")) break;
      states = indexCapturedProofs(
        currentRows(os.processes(), byPgid),
        list,
      ).states;
    }
    return states;
  };
  const unproven = new Set<number>();
  const signalled: number[] = [];
  for (const [pgid, state] of statesFor(groups)) {
    if (state === "missing") unproven.add(pgid);
    if (state === "owned" && os.isGroupAlive(pgid)) signalled.push(pgid);
  }
  if (signalled.length === 0) return { unproven: [...unproven] };
  for (const pgid of signalled) os.killGroup(pgid, "SIGTERM");
  const deadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < deadline &&
    signalled.some((pgid) => os.isGroupAlive(pgid))
  ) {
    await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
  }
  const signalledProofs = signalled.flatMap((pgid) => byPgid.get(pgid) ?? []);
  for (const [pgid, state] of statesFor(signalledProofs)) {
    if (state === "missing") unproven.add(pgid);
    if (state === "owned" && os.isGroupAlive(pgid)) {
      os.killGroup(pgid, "SIGKILL");
    }
  }
  return { unproven: [...unproven] };
}
