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
import { isENOENT } from "./fs.js";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";
import { hostOs } from "./os/index.js";
import type { Os } from "./os/types.js";
import { errorMessage } from "./text.js";

/** Grace between SIGTERM and SIGKILL on a reaped ledger group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd ledger group to exit. */
const REAP_POLL_MS = 20;

/**
 * Thrown when a ledger reap cannot verify ownership or read the prior
 * evidence: the ledger is unreadable or corrupt, the process table is
 * unavailable, or a live group's leader no longer reports its recorded start
 * token. No group whose ownership was not proven is signalled, and the ledger
 * stays intact for the next claim.
 */
export class LaunchLedgerUnresolvedError extends Error {
  constructor(ledgerFile: string, reason = "ownership could not be verified") {
    super(
      `launch ledger reap unresolved for ${ledgerFile}: ${reason}; no unproven group was signalled and the ledger is intact`,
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

/**
 * The ledger's entries; a missing ledger reads as empty. Any other read
 * failure or a corrupt line is unresolved evidence, never an empty ledger.
 */
function readLaunchLedger(ledgerFile: string): LaunchLedgerEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(ledgerFile, "utf8");
  } catch (error) {
    if (isENOENT(error)) return [];
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger unreadable (${errorMessage(error)})`,
    );
  }
  const entries: LaunchLedgerEntry[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? "").trim();
    if (line === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new LaunchLedgerUnresolvedError(
        ledgerFile,
        `ledger line ${index + 1} unreadable (${errorMessage(error)})`,
      );
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new LaunchLedgerUnresolvedError(
        ledgerFile,
        `ledger line ${index + 1} is not an entry`,
      );
    }
    const { pgid, startTime } = value as {
      pgid?: unknown;
      startTime?: unknown;
    };
    if (typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 1) {
      throw new LaunchLedgerUnresolvedError(
        ledgerFile,
        `ledger line ${index + 1} has an invalid pgid`,
      );
    }
    if (startTime !== undefined && typeof startTime !== "string") {
      throw new LaunchLedgerUnresolvedError(
        ledgerFile,
        `ledger line ${index + 1} has an invalid start token`,
      );
    }
    entries.push(startTime === undefined ? { pgid } : { pgid, startTime });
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
  entries: readonly LaunchLedgerEntry[],
  ownPgid: number | undefined,
): { targets: LedgerTarget[]; unresolved: boolean } {
  const targets: LedgerTarget[] = [];
  let unresolved = false;
  for (const entry of entries) {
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
 * ledger once ownership was resolved for every entry; an unreadable or
 * corrupt ledger, an unavailable table, or an unreadable live owner throws and
 * leaves it intact for the next claim. With no token entries (a missing,
 * empty or legacy ledger) nothing is signalled and no snapshot is required.
 */
export function reapLaunchLedger(lockPath: string): void {
  const ledgerFile = launchLedgerPathForLock(lockPath);
  const entries = readLaunchLedger(ledgerFile);
  if (!entries.some((entry) => entry.startTime !== undefined)) {
    clearLaunchLedger(ledgerFile);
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
  const claimed = claimedLedgerTargets(os, entries, ownPgid);
  const reaped = reapLedgerTargets(os, claimed.targets);
  if (claimed.unresolved || reaped) {
    throw new LaunchLedgerUnresolvedError(ledgerFile);
  }
  clearLaunchLedger(ledgerFile);
}
