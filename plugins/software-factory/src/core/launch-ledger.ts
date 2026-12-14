/**
 * Per-launch ledger of spawned child groups, beside the launch lock. A
 * launch killed with SIGKILL cannot run its own cleanup, so the next launch
 * that takes over the stale lock reaps the groups this ledger names —
 * identified by pgid plus the leader's start time, so a reused pid naming a
 * different process is never touched.
 */

import fs from "node:fs";
import path from "node:path";
import { hostOs } from "./os/index.js";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";

/** Grace between SIGTERM and SIGKILL on a reaped ledger group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd ledger group to exit. */
const REAP_POLL_MS = 20;

/** Thrown when a ledger reap cannot read the process table, so nothing is signalled. */
export class LaunchLedgerUnresolvedError extends Error {
  constructor(ledgerFile: string) {
    super(
      `launch ledger reap unresolved for ${ledgerFile}: process table unavailable; nothing was signalled and the ledger is intact`,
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

/** Ledgered groups whose leader still carries its recorded start time. */
function liveLedgerGroups(
  ledgerFile: string,
  ownPgid: number | undefined,
): Set<number> {
  const os = hostOs();
  const live = new Set<number>();
  for (const entry of readLaunchLedger(ledgerFile)) {
    if (entry.pgid === ownPgid || entry.startTime === undefined) continue;
    if (!os.isGroupAlive(entry.pgid)) continue;
    if (os.processStartTime(entry.pgid) !== entry.startTime) continue;
    live.add(entry.pgid);
  }
  return live;
}

/**
 * Reaps the ledger beside `lockPath`: every live entry whose leader still
 * carries the recorded start time is SIGTERM'd, then SIGKILL'd after the
 * grace period if it survives. A verified process-table read clears the
 * ledger; an unavailable table throws and leaves it intact. The factory's
 * own process group is never a target.
 */

export function reapLaunchLedger(lockPath: string): void {
  const ledgerFile = launchLedgerPathForLock(lockPath);
  const os = hostOs();
  const table = os.processes();
  if (table === undefined) throw new LaunchLedgerUnresolvedError(ledgerFile);
  const ownPgid = table.find((proc) => proc.pid === process.pid)?.pgid;
  const live = liveLedgerGroups(ledgerFile, ownPgid);
  try {
    if (live.size > 0) {
      for (const pgid of live) os.killGroup(pgid, "SIGTERM");
      const deadline = Date.now() + REAP_GRACE_MS;
      while (
        Date.now() < deadline &&
        Array.from(live).some((pgid) => os.isGroupAlive(pgid))
      ) {
        sleepSync(REAP_POLL_MS);
      }
      for (const pgid of live) {
        if (os.isGroupAlive(pgid)) os.killGroup(pgid, "SIGKILL");
      }
    }
  } finally {
    clearLaunchLedger(ledgerFile);
  }
}
