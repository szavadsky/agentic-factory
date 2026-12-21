/**
 * Launch ledger file storage: appends dedupe by pgid and compact past a small
 * threshold, unregister compaction is amortised, and reads reject corrupt
 * prior evidence instead of treating it as empty. Appends record only the
 * identity fields their caller supplies: registration passes the claim's
 * captured token alone, never a later pid lookup. The reap logic lives in
 * `launch-ledger.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "./fs.js";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";
import { hostOs } from "./os/index.js";
import type { OsProcess } from "./os/types.js";
import { errorMessage } from "./text.js";

/** Register-time compaction kicks in once the ledger grows past this many entries. */
const LEDGER_COMPACT_THRESHOLD = 64;

/**
 * Thrown when a ledger reap cannot verify ownership or read the prior
 * evidence: the ledger is unreadable or corrupt, the process snapshot is
 * unavailable, a live group's identity cannot be read, a stop stayed
 * unverified or the ledger removal failed. No group whose ownership was not
 * proven is signalled, and the ledger stays intact for the next claim.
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

/** Clears the active ledger path when it is `ledgerFile`. */
export function detachLaunchLedger(ledgerFile: string): void {
  if (ledgerPath === ledgerFile) ledgerPath = undefined;
}

/** One snapshot indexed by pid; undefined when the host cannot read its table. */
export function snapshotByPid(
  table: readonly OsProcess[] | undefined,
): Map<number, OsProcess> | undefined {
  if (table === undefined) return undefined;
  const byPid = new Map<number, OsProcess>();
  for (const proc of table) byPid.set(proc.pid, proc);
  return byPid;
}

/** The entry for one spawned group: numeric start first, legacy token alongside when known. */
function ledgerEntry(
  pgid: number,
  startTime: string | undefined,
  startedAt: number | undefined,
): LaunchLedgerEntry {
  return {
    pgid,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(startTime === undefined ? {} : { startTime }),
  };
}

/**
 * Rewrites the ledger file with `entries` (atomically via a sibling temp
 * file); an empty list clears the file. Best-effort: a failed rewrite leaves
 * the prior file in place and is reported to the caller as `false`.
 */
function writeLaunchLedger(
  ledgerFile: string,
  entries: readonly LaunchLedgerEntry[],
): boolean {
  if (entries.length === 0) {
    clearLaunchLedger(ledgerFile);
    return true;
  }
  const tmp = `${ledgerFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(
      tmp,
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
    fs.renameSync(tmp, ledgerFile);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    return false;
  }
}

/** The last entry per pgid, in first-seen pgid order: the ledger's live set. */
function dedupeByPgid(
  entries: readonly LaunchLedgerEntry[],
): LaunchLedgerEntry[] {
  const byPgid = new Map<number, LaunchLedgerEntry>();
  for (const entry of entries) byPgid.set(entry.pgid, entry);
  return Array.from(byPgid.values());
}

/**
 * Appends one spawned child group with only the identity fields supplied.
 * Registration passes the claim's captured token alone; a later pid lookup
 * must never strengthen it, and both fields must come from one observation
 * when supplied. Appends dedupe by pgid (a re-registered group replaces its
 * earlier entry instead of stacking duplicates), and past a small threshold
 * the rewrite doubles as a compaction that drops entries whose pgid is absent
 * from the snapshot.
 */
export function appendLaunchLedger(
  pgid: number,
  startTime: string | undefined,
  startedAt?: number,
): void {
  if (ledgerPath === undefined || pgid <= 0) return;
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const existing = readLedgerTolerant(ledgerPath);
    const entry = ledgerEntry(pgid, startTime, startedAt);
    if (existing === undefined) {
      // Unreadable or corrupt: keep the append-only behaviour; the next
      // reap reports the corrupt evidence instead of silently dropping it.
      fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
      return;
    }
    const withoutSame = existing.filter((e) => e.pgid !== pgid);
    if (existing.length > LEDGER_COMPACT_THRESHOLD) {
      const snapshot = snapshotByPid(hostOs().processes());
      const live = dedupeByPgid(withoutSame).filter(
        (e) => snapshot === undefined || snapshot.has(e.pgid),
      );
      writeLaunchLedger(ledgerPath, [...live, entry]);
      return;
    }
    if (withoutSame.length !== existing.length) {
      writeLaunchLedger(ledgerPath, [...withoutSame, entry]);
      return;
    }
    fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // A ledger write must never break the spawn it records.
  }
}

/**
 * Removes every entry for `pgid` from the current launch's ledger (the
 * group was unregistered: its leader exited), amortised: while the ledger
 * is at or below `LEDGER_COMPACT_THRESHOLD` this returns without rewriting
 * it — append-time compaction and reap handle dead entries — and only past
 * the threshold does it rewrite without the pgid. Best-effort like an
 * append; a missing or unreadable ledger is already clear of the entry.
 */
export function removeLaunchLedgerEntry(pgid: number): void {
  if (ledgerPath === undefined || pgid <= 0) return;
  try {
    const existing = readLedgerTolerant(ledgerPath);
    if (existing === undefined) return;
    if (existing.length <= LEDGER_COMPACT_THRESHOLD) return;
    const kept = existing.filter((e) => e.pgid !== pgid);
    if (kept.length === existing.length) return;
    writeLaunchLedger(ledgerPath, kept);
  } catch {
    // A ledger write must never break the exit that retires the group.
  }
}

/**
 * The ledger's entries; a missing ledger reads as empty. Any other read
 * failure or a corrupt line is unresolved evidence, never an empty ledger.
 */
export function readLaunchLedger(ledgerFile: string): LaunchLedgerEntry[] {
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
    const lineNumber = index + 1;
    entries.push(
      ledgerEntryFromValue(
        parseLedgerLine(line, lineNumber, ledgerFile),
        lineNumber,
        ledgerFile,
      ),
    );
  }
  return entries;
}

/** Parses one ledger line as JSON; an unreadable line is unresolved evidence. */
function parseLedgerLine(
  line: string,
  lineNumber: number,
  ledgerFile: string,
): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger line ${lineNumber} unreadable (${errorMessage(error)})`,
    );
  }
}

/**
 * Validates one parsed ledger value and returns its normalized entry; a
 * non-object value or an invalid field is unresolved evidence.
 */
function ledgerEntryFromValue(
  value: unknown,
  lineNumber: number,
  ledgerFile: string,
): LaunchLedgerEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger line ${lineNumber} is not an entry`,
    );
  }
  const { pgid, startedAt, startTime } = value as {
    pgid?: unknown;
    startedAt?: unknown;
    startTime?: unknown;
  };
  if (typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 1) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger line ${lineNumber} has an invalid pgid`,
    );
  }
  if (
    startedAt !== undefined &&
    (typeof startedAt !== "number" ||
      !Number.isSafeInteger(startedAt) ||
      startedAt < 0)
  ) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger line ${lineNumber} has an invalid startedAt`,
    );
  }
  if (startTime !== undefined && typeof startTime !== "string") {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      `ledger line ${lineNumber} has an invalid start token`,
    );
  }
  return ledgerEntry(
    pgid,
    startTime as string | undefined,
    startedAt as number | undefined,
  );
}

/**
 * The ledger's entries for append/remove paths, or undefined when the file
 * is unreadable or corrupt. Append/remove are best-effort bookkeeping and
 * never turn corrupt evidence into a silent rewrite.
 */
function readLedgerTolerant(
  ledgerFile: string,
): LaunchLedgerEntry[] | undefined {
  try {
    return readLaunchLedger(ledgerFile);
  } catch {
    return undefined;
  }
}

/** Removes the ledger file; a missing ledger is already clear. */
export function clearLaunchLedger(ledgerFile: string): void {
  try {
    fs.unlinkSync(ledgerFile);
  } catch {
    // Already gone.
  }
}
