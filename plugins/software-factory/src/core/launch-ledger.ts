/**
 * Per-launch ledger of spawned child groups, beside the launch lock. A
 * takeover reaps the groups it names by pgid plus the leader's identity
 * recorded at registration. Registration records the claim's opaque start
 * token alone: a later PID lookup never strengthens it, because the pid can
 * be reused between capture and registration. Persisted `startedAt` and
 * dual-identity entries are still reaped from ONE snapshot per signal phase
 * (SIGTERM, then SIGKILL), verifying every recorded identity; conflicting or
 * mismatched stored identities spare the group. Token entries resolve with one
 * `processStartTime` per distinct pgid per phase. Appends and reap keep the
 * file O(live children) amortised, compacting past a small threshold.
 *
 * Once a group is proven owned, every member identity readable in the claim
 * snapshot is retained alongside the leader identity, so a POSIX leader
 * exiting during the grace does not strand a verified surviving member: any
 * captured member re-proven by pid and identity anchors the group. A live
 * group with no captured identity left is a replacement and is spared; missing
 * proof, a stop not observed after SIGKILL or a failed ledger removal leaves
 * the takeover unresolved with the ledger intact — mere signal delivery never
 * retires it.
 */

import fs from "node:fs";
import { isENOENT } from "./fs.js";
import { retryFsSync } from "./fs-retry.js";
import {
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  readLaunchLedger,
  snapshotByPid,
} from "./launch-ledger-store.js";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";
import { logger } from "./logger.js";
import { hostOs } from "./os/index.js";
import type { Os, OsProcess } from "./os/types.js";
import { errorMessage } from "./text.js";

export {
  appendLaunchLedger,
  clearLaunchLedger,
  detachLaunchLedger,
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  removeLaunchLedgerEntry,
  setLaunchLedgerPath,
} from "./launch-ledger-store.js";

/** Grace between SIGTERM and SIGKILL on a reaped ledger group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd ledger group to exit. */
const REAP_POLL_MS = 20;

/**
 * Strictly retires the ledger file: a missing ledger is already clear, but
 * any other removal failure is unresolved evidence and throws, leaving the
 * takeover visibly unresolved rather than silently assuming cleanup.
 */
function retireLaunchLedger(ledgerFile: string): void {
  try {
    retryFsSync(() => fs.unlinkSync(ledgerFile));
  } catch (error) {
    if (isENOENT(error)) return;
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger removal failed (${errorMessage(error)})`,
    );
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** One captured process identity: the start instant and/or opaque token observed for it. */
interface CapturedIdentity {
  startedAt?: number;
  token?: string;
}

/** A ledgered group proven owned at claim, with every member identity retained for its signals. */
interface LedgerTarget {
  pgid: number;
  identities: ReadonlyMap<number, CapturedIdentity>;
}

/** One pgid's collapsed ledger identity; `conflicted` when stored entries disagree. */
interface LedgerClaim extends LaunchLedgerEntry {
  conflicted: boolean;
}

/** Where one ledgered group stands against a fresh observation. */
type GroupOwnership = "owned" | "replaced" | "gone" | "unresolved";

/** One snapshot row's identity: numeric start first, opaque token when the row carries none. */
function captureRowIdentity(
  os: Os,
  row: OsProcess,
): CapturedIdentity | undefined {
  if (row.startedAt !== undefined) return { startedAt: row.startedAt };
  const token = os.processStartTime(row.pid);
  return token === undefined ? undefined : { token };
}

/**
 * Whether a ledger entry still names its group on this snapshot: `owned`
 * while every recorded identity matches the row, `gone` when the pgid is
 * absent, `replaced` when a live pgid reports another identity and
 * `unresolved` when its identity cannot be read.
 */
function entryOwnership(
  os: Os,
  entry: LaunchLedgerEntry,
  row: OsProcess | undefined,
): GroupOwnership {
  if (row === undefined) return "gone";
  let proved = false;
  if (entry.startedAt !== undefined) {
    if (row.startedAt !== undefined) {
      if (row.startedAt !== entry.startedAt) return "replaced";
      proved = true;
    } else if (entry.startTime === undefined) {
      return "unresolved";
    }
  }
  if (entry.startTime !== undefined) {
    const startTime = os.processStartTime(entry.pgid);
    if (startTime === undefined) {
      return os.isProcessAlive(entry.pgid) ? "unresolved" : "gone";
    }
    if (startTime !== entry.startTime) return "replaced";
    proved = true;
  }
  return proved ? "owned" : "unresolved";
}

/**
 * The identities captured at claim: the leader entry's identity plus every
 * group member identity readable in the claim snapshot. A member whose
 * identity cannot be read is simply left unproven.
 */
function captureTargetIdentities(
  os: Os,
  entry: LaunchLedgerEntry,
  table: readonly OsProcess[],
): Map<number, CapturedIdentity> {
  const identities = new Map<number, CapturedIdentity>();
  const leader: CapturedIdentity = {};
  if (entry.startedAt !== undefined) leader.startedAt = entry.startedAt;
  if (entry.startTime !== undefined) leader.token = entry.startTime;
  if (leader.startedAt !== undefined || leader.token !== undefined) {
    identities.set(entry.pgid, leader);
  }
  for (const row of table) {
    if (row.pid === entry.pgid) continue;
    if (row.pgid !== entry.pgid && row.pid !== entry.pgid) continue;
    const identity = captureRowIdentity(os, row);
    if (identity !== undefined) identities.set(row.pid, identity);
  }
  return identities;
}

/** Whether one live row still carries a captured identity. */
function matchCapturedIdentity(
  os: Os,
  captured: CapturedIdentity,
  row: OsProcess,
): "match" | "mismatch" | "unreadable" {
  let matched = false;
  if (captured.startedAt !== undefined) {
    if (row.startedAt !== undefined) {
      if (row.startedAt !== captured.startedAt) return "mismatch";
      matched = true;
    } else if (captured.token === undefined) {
      return "unreadable";
    }
  }
  if (captured.token !== undefined) {
    const token = os.processStartTime(row.pid);
    if (token === undefined) return "unreadable";
    if (token !== captured.token) return "mismatch";
    matched = true;
  }
  return matched ? "match" : "unreadable";
}

/**
 * A target's standing against a snapshot: `owned` while any group member
 * matches its captured pid and identity (the member anchor); a live group
 * whose members all report readable non-matching identities is a replacement
 * and is spared; a member with unreadable identity leaves it unresolved.
 * Rows whose processes have vanished count as gone rather than replaced.
 */
function memberOwnership(
  os: Os,
  target: LedgerTarget,
  table: readonly OsProcess[],
): GroupOwnership {
  const members = table.filter(
    (row) => row.pgid === target.pgid || row.pid === target.pgid,
  );
  if (members.length === 0) return "gone";
  let unreadable = false;
  let live = false;
  for (const member of members) {
    const captured = target.identities.get(member.pid);
    if (captured === undefined) {
      if (captureRowIdentity(os, member) === undefined) {
        if (os.isProcessAlive(member.pid)) unreadable = true;
        continue;
      }
      live = true;
      continue;
    }
    const proof = matchCapturedIdentity(os, captured, member);
    if (proof === "match") return "owned";
    if (proof === "unreadable") {
      if (!os.isProcessAlive(member.pid)) continue;
      unreadable = true;
    }
    live = true;
  }
  if (unreadable) return "unresolved";
  return live ? "replaced" : "gone";
}

/** A target's standing after a signal: a dead group is gone; a live one is judged on a fresh snapshot. */
function observedOwnership(os: Os, target: LedgerTarget): GroupOwnership {
  if (!os.isGroupAlive(target.pgid)) return "gone";
  const table = os.processes();
  if (table === undefined) return "unresolved";
  return memberOwnership(os, target, table);
}

/** Collapses entries by pgid; disagreeing stored identities are conflicted. */
function collapseLedgerClaims(
  entries: readonly LaunchLedgerEntry[],
): LedgerClaim[] {
  const byPgid = new Map<number, LedgerClaim>();
  for (const entry of entries) {
    const prior = byPgid.get(entry.pgid);
    if (prior === undefined) {
      byPgid.set(entry.pgid, { ...entry, conflicted: false });
      continue;
    }
    const conflict =
      (prior.startedAt !== undefined &&
        entry.startedAt !== undefined &&
        prior.startedAt !== entry.startedAt) ||
      (prior.startTime !== undefined &&
        entry.startTime !== undefined &&
        prior.startTime !== entry.startTime);
    if (conflict) {
      prior.conflicted = true;
      continue;
    }
    prior.startedAt ??= entry.startedAt;
    prior.startTime ??= entry.startTime;
  }
  return Array.from(byPgid.values());
}

/**
 * The claim snapshot's owned targets: entries without any identity, the
 * factory's own group and conflicted entries whose stored identities disagree
 * are never targets, a live leader whose recorded identity cannot be read
 * counts as unresolved ownership.
 */
function claimedTargets(
  os: Os,
  claims: readonly LedgerClaim[],
  ownPgid: number | undefined,
  table: readonly OsProcess[],
): { targets: LedgerTarget[]; unresolved: boolean } {
  const rows = snapshotByPid(table);
  const targets: LedgerTarget[] = [];
  let unresolved = false;
  for (const claim of claims) {
    if (claim.pgid === ownPgid) continue;
    if (claim.conflicted) {
      logger.warn(
        `launch ledger: sparing pgid ${claim.pgid} whose stored start identities conflict`,
      );
      continue;
    }
    if (claim.startedAt === undefined && claim.startTime === undefined)
      continue;
    const ownership = entryOwnership(os, claim, rows?.get(claim.pgid));
    if (ownership === "unresolved") {
      unresolved = true;
      continue;
    }
    if (ownership !== "owned") continue;
    targets.push({
      pgid: claim.pgid,
      identities: captureTargetIdentities(os, claim, table),
    });
  }
  return { targets, unresolved };
}

/**
 * Retires the claimed targets: SIGTERM, wait out the grace on liveness, then
 * SIGKILL only the survivors a fresh snapshot still proves owned through a
 * captured member. A target unreadable at either signal is left alive and
 * reported unresolved. After SIGKILL, delivery alone does not resolve a
 * target: it must be observed gone or replaced within a further grace,
 * failing which it is reported unresolved. Returns whether any ownership
 * stayed unproven.
 */
function reapLedgerTargets(os: Os, targets: readonly LedgerTarget[]): boolean {
  let unresolved = false;
  for (const target of targets) os.killGroup(target.pgid, "SIGTERM");
  const deadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < deadline &&
    targets.some((target) => os.isGroupAlive(target.pgid))
  ) {
    sleepSync(REAP_POLL_MS);
  }
  const table = os.processes();
  if (table === undefined) return true;
  const killed: LedgerTarget[] = [];
  for (const target of targets) {
    const ownership = memberOwnership(os, target, table);
    if (ownership === "owned") {
      os.killGroup(target.pgid, "SIGKILL");
      killed.push(target);
    } else if (ownership === "unresolved") {
      unresolved = true;
    }
  }
  const killDeadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < killDeadline &&
    killed.some((target) => observedOwnership(os, target) === "owned")
  ) {
    sleepSync(REAP_POLL_MS);
  }
  for (const target of killed) {
    const ownership = observedOwnership(os, target);
    if (ownership === "owned" || ownership === "unresolved") unresolved = true;
  }
  return unresolved;
}

/**
 * Reaps the ledger beside `lockPath`: each group still carrying its recorded
 * identity in the SIGTERM snapshot is SIGTERM'd, and SIGKILL'd after the grace
 * only while a fresh snapshot still proves it through a captured member (the
 * leader entry identity plus every member identity captured at claim). A
 * replaced group, or one whose stored identities conflict, is spared; the
 * factory's own group is never a target. The ledger is retired only once every
 * entry is resolved, every stop is observed and removal succeeds; missing
 * proof, an unverified stop or a failed removal throws and leaves it intact
 * for the next claim. With no identity entries (a missing, empty or legacy
 * ledger) nothing is signalled and no snapshot is required.
 */
export function reapLaunchLedger(lockPath: string): void {
  const ledgerFile = launchLedgerPathForLock(lockPath);
  const entries = readLaunchLedger(ledgerFile);
  const identified = entries.some(
    (entry) => entry.startedAt !== undefined || entry.startTime !== undefined,
  );
  if (!identified) {
    retireLaunchLedger(ledgerFile);
    return;
  }
  const os = hostOs();
  const table = os.processes();
  if (table === undefined) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      "process table unavailable",
    );
  }
  const ownPgid = table.find((proc) => proc.pid === process.pid)?.pgid;
  const claims = collapseLedgerClaims(entries);
  const claimed = claimedTargets(os, claims, ownPgid, table);
  const reaped =
    claimed.targets.length > 0 && reapLedgerTargets(os, claimed.targets);
  if (claimed.unresolved || reaped) {
    throw new LaunchLedgerUnresolvedError(ledgerFile);
  }
  retireLaunchLedger(ledgerFile);
}
