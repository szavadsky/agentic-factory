/**
 * Per-launch ledger of spawned child groups, beside the launch lock. A
 * launch killed with SIGKILL cannot run its own cleanup, so the next launch
 * that takes over the stale lock reaps the groups this ledger names —
 * identified by pgid plus the leader's start time, so a reused pid naming a
 * different process is never touched. Each identity is retained from
 * selection through SIGTERM and the grace to SIGKILL, and every signal
 * re-checks that the leader still carries it.
 */

import fs from "node:fs";
import path from "node:path";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";
import { hostOs } from "./os/index.js";
import type { Os } from "./os/types.js";

/** Grace between SIGTERM and SIGKILL on a reaped ledger group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd ledger group to exit. */
const REAP_POLL_MS = 20;

/**
 * Thrown when a ledger reap cannot verify ownership: the process table is
 * unavailable, or a live group's leader no longer reports its recorded start
 * token. No group whose ownership was not proven is signalled, and the ledger
 * stays intact for the next claim.
 */
export class LaunchLedgerUnresolvedError extends Error {
  constructor(ledgerFile: string) {
    super(
      `launch ledger reap unresolved for ${ledgerFile}: ownership could not be verified; no unproven group was signalled and the ledger is intact`,
    );
    this.name = "LaunchLedgerUnresolvedError";
  }
}

/** The ledger this process appends to; set when its launch takes its lock. */
let ledgerPath: string | undefined;

/** The ledger file beside a launch lock. */
export function launchLedgerPathForLock(lockPath: string): string {
  return `${lockPath}.ledger`;
}

/** Points `registerChildGroup` appends at `path` (or nowhere when undefined). */
export function setLaunchLedgerPath(ledgerFile: string | undefined): void {
  ledgerPath = ledgerFile;
}

/** Appends one spawned child group to the current launch's ledger; the caller's start token is recorded. */
export function appendLaunchLedger(
  pgid: number,
  startTime: string | undefined,
): void {
  if (ledgerPath === undefined || pgid <= 0) return;
  try {
    const entry: LaunchLedgerEntry =
      startTime === undefined ? { pgid } : { pgid, startTime };
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // A ledger write must never break the spawn it records.
  }
}

/** The ledger's entries; a missing or corrupt ledger reads as empty. */
function readLaunchLedger(ledgerFile: string): LaunchLedgerEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(ledgerFile, "utf8");
  } catch {
    return [];
  }
  const entries: LaunchLedgerEntry[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null) continue;
      const { pgid, startTime } = value as {
        pgid?: unknown;
        startTime?: unknown;
      };
      if (typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 1)
        continue;
      entries.push(
        typeof startTime === "string" ? { pgid, startTime } : { pgid },
      );
    } catch {
      // A corrupt line contributes no entry.
    }
  }
  return entries;
}

/** Removes the ledger file; a missing ledger is already clear. */
export function clearLaunchLedger(ledgerFile: string): void {
  try {
    fs.unlinkSync(ledgerFile);
  } catch {
    // Already gone.
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A ledgered group whose recorded start token is the identity every signal must still match. */
interface LedgerTarget {
  pgid: number;
  startTime: string;
}

/** Where one ledgered group stands on a fresh read. */
type GroupOwnership = "owned" | "replaced" | "gone" | "unresolved";

/**
 * The group's standing against the current process table: `owned` only while
 * the group is alive and its leader reports the ledgered start token; a live
 * group reporting another token is a replacement and is spared; one reporting
 * no token cannot be proven and is unresolved.
 */
function groupOwnership(os: Os, target: LedgerTarget): GroupOwnership {
  if (!os.isGroupAlive(target.pgid)) return "gone";
  const startTime = os.processStartTime(target.pgid);
  if (startTime === undefined) return "unresolved";
  return startTime === target.startTime ? "owned" : "replaced";
}

/**
 * The ledger's groups still provably owned on this read, each carrying the
 * token that later signals must match. Entries with no token (an older
 * ledger) and the factory's own group are never targets; a live group whose
 * token cannot be read counts as unresolved ownership.
 */
function claimedLedgerTargets(
  os: Os,
  ledgerFile: string,
  ownPgid: number | undefined,
): { targets: LedgerTarget[]; unresolved: boolean } {
  const targets: LedgerTarget[] = [];
  let unresolved = false;
  for (const entry of readLaunchLedger(ledgerFile)) {
    if (entry.pgid === ownPgid || entry.startTime === undefined) continue;
    const target = { pgid: entry.pgid, startTime: entry.startTime };
    const ownership = groupOwnership(os, target);
    if (ownership === "owned") targets.push(target);
    else if (ownership === "unresolved") unresolved = true;
  }
  return { targets, unresolved };
}

/**
 * Retires the claimed targets: SIGTERM while the token still matches, wait out
 * the grace on liveness, then SIGKILL the survivors whose token still
 * matches. A target whose token is unreadable at either signal is left alive
 * and reported unresolved. Returns whether any ownership stayed unproven.
 */
function reapLedgerTargets(os: Os, targets: readonly LedgerTarget[]): boolean {
  let unresolved = false;
  for (const target of targets) {
    const ownership = groupOwnership(os, target);
    if (ownership === "owned") os.killGroup(target.pgid, "SIGTERM");
    else if (ownership === "unresolved") unresolved = true;
  }
  const deadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < deadline &&
    targets.some((target) => os.isGroupAlive(target.pgid))
  ) {
    sleepSync(REAP_POLL_MS);
  }
  for (const target of targets) {
    const ownership = groupOwnership(os, target);
    if (ownership === "owned") os.killGroup(target.pgid, "SIGKILL");
    else if (ownership === "unresolved") unresolved = true;
  }
  return unresolved;
}

/**
 * Reaps the ledger beside `lockPath`: each group still carrying its recorded
 * leader start token is SIGTERM'd, and SIGKILL'd after the grace if that token
 * still names it. A group replaced by a pid reuser is spared; the factory's
 * own group is never a target. A verified process-table read clears the
 * ledger once ownership was resolved for every entry; an unavailable table or
 * an unreadable live owner throws and leaves it intact for the next claim.
 */
export function reapLaunchLedger(lockPath: string): void {
  const ledgerFile = launchLedgerPathForLock(lockPath);
  const os = hostOs();
  const table = os.processes();
  if (table === undefined) throw new LaunchLedgerUnresolvedError(ledgerFile);
  const ownPgid = table.find((proc) => proc.pid === process.pid)?.pgid;
  const claimed = claimedLedgerTargets(os, ledgerFile, ownPgid);
  const reaped = reapLedgerTargets(os, claimed.targets);
  if (claimed.unresolved || reaped) {
    throw new LaunchLedgerUnresolvedError(ledgerFile);
  }
  clearLaunchLedger(ledgerFile);
}
