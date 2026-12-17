/**
 * Per-launch ledger of spawned child groups, beside the launch lock. A
 * takeover reaps the groups it names by pgid plus the leader's identity
 * recorded at registration. Registration records the claim's opaque start
 * token alone: a later PID lookup never strengthens it, because the pid can
 * be reused between capture and registration. Persisted `startedAt` and
 * dual-identity entries are still reaped from ONE snapshot per signal phase
 * (SIGTERM, then SIGKILL), verifying every recorded identity; conflicting
 * or missing proof never authorizes a signal. Token entries use one
 * `processStartTime` per distinct pgid per phase and are spared as
 * replaced-unknown when unreadable. Only an unavailable snapshot leaves a
 * reap unresolved and blocks the claim. Appends and reap keep the file
 * O(live children) amortised, compacting past a small threshold.
 */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "./fs.js";
import type { LaunchLedgerEntry } from "./launch-ledger-types.js";
import { logger } from "./logger.js";
import { hostOs } from "./os/index.js";
import type { Os, OsProcess } from "./os/types.js";
import { errorMessage } from "./text.js";

/** Grace between SIGTERM and SIGKILL on a reaped ledger group. */
const REAP_GRACE_MS = 200;

/** Poll step while waiting for a SIGTERM'd ledger group to exit. */
const REAP_POLL_MS = 20;

/** Register-time compaction kicks in once the ledger grows past this many entries. */
const LEDGER_COMPACT_THRESHOLD = 64;

/**
 * Thrown when a ledger reap cannot verify ownership or read the prior
 * evidence: the ledger is unreadable or corrupt, or the process snapshot is
 * unavailable. No group whose ownership was not proven is signalled, and the
 * ledger stays intact for the next claim.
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

/** One snapshot indexed by pid; undefined when the host cannot read its table. */
function snapshotByPid(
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
 * when supplied. Appends dedupe by pgid and compact past a small threshold.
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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Where one ledgered group stands against one snapshot: `owned` only while
 * every recorded identity matches the leader; `gone` when absent from the
 * snapshot; `replaced` when an identity differs (a reuser or conflict);
 * `unknown` when proof cannot be read. A legacy `startedAt` falls back to
 * the token only when the table does not report start instants.
 */
type GroupOwnership = "owned" | "gone" | "replaced" | "unknown";

function groupOwnership(
  os: Os,
  entry: LaunchLedgerEntry,
  row: OsProcess | undefined,
): GroupOwnership {
  if (row === undefined) return "gone";
  let proved = false;
  if (entry.startedAt !== undefined) {
    if (row.startedAt === undefined) {
      if (entry.startTime === undefined) return "unknown";
    } else {
      if (row.startedAt !== entry.startedAt) return "replaced";
      proved = true;
    }
  }
  if (entry.startTime !== undefined) {
    const startTime = os.processStartTime(entry.pgid);
    if (startTime === undefined) return "unknown";
    if (startTime !== entry.startTime) return "replaced";
    proved = true;
  }
  return proved ? "owned" : "unknown";
}

/** Logs a spared group whose recorded identity could not be read from the snapshot. */
function spareUnknown(entry: LaunchLedgerEntry): void {
  logger.warn(
    `launch ledger: sparing pgid ${entry.pgid} whose recorded start identity is unreadable (replaced-unknown)`,
  );
}

/** One pgid's collapsed ledger identity; `conflicted` when stored entries disagree. */
interface LedgerClaim extends LaunchLedgerEntry {
  conflicted: boolean;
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
 * Takes the phase's ONE fresh snapshot; an unavailable table is the only
 * unresolved ownership: block the claim with the ledger intact.
 */
function phaseSnapshot(os: Os, ledgerFile: string): Map<number, OsProcess> {
  const snapshot = snapshotByPid(os.processes());
  if (snapshot === undefined) {
    throw new LaunchLedgerUnresolvedError(
      ledgerFile,
      "process table unavailable",
    );
  }
  return snapshot;
}

/** The claims one snapshot proves owned; conflicted, unknown and own groups are spared. */
function termOwnedClaims(
  os: Os,
  claims: readonly LedgerClaim[],
  snapshot: Map<number, OsProcess>,
): LaunchLedgerEntry[] {
  const ownPgid = snapshot.get(process.pid)?.pgid;
  const owned: LaunchLedgerEntry[] = [];
  for (const claim of claims) {
    if (claim.pgid === ownPgid) continue;
    if (claim.conflicted) {
      logger.warn(
        `launch ledger: sparing pgid ${claim.pgid} whose stored start identities conflict`,
      );
      continue;
    }
    const ownership = groupOwnership(os, claim, snapshot.get(claim.pgid));
    if (ownership === "owned") {
      owned.push(ledgerEntry(claim.pgid, claim.startTime, claim.startedAt));
    } else if (ownership === "unknown") spareUnknown(claim);
  }
  return owned;
}

/** SIGKILLs the still-owned entries a fresh snapshot re-proves. */
function killOwnedEntries(
  os: Os,
  owned: readonly LaunchLedgerEntry[],
  snapshot: Map<number, OsProcess>,
): void {
  const ownPgid = snapshot.get(process.pid)?.pgid;
  for (const entry of owned) {
    if (entry.pgid === ownPgid) continue;
    const ownership = groupOwnership(os, entry, snapshot.get(entry.pgid));
    if (ownership === "owned") os.killGroup(entry.pgid, "SIGKILL");
    else if (ownership === "unknown") spareUnknown(entry);
  }
}

/**
 * Reaps the ledger beside `lockPath`: groups proven owned in the SIGTERM
 * snapshot are SIGTERM'd, and after the grace SIGKILL'd only while a fresh
 * snapshot still proves them. Replaced, conflicted or unreadable identities
 * are spared and logged; the factory's own group is never a target. A
 * resolved reap clears the ledger; an unavailable snapshot keeps the owned
 * entries and throws. An unreadable or corrupt ledger throws intact.
 */
export function reapLaunchLedger(lockPath: string): void {
  const ledgerFile = launchLedgerPathForLock(lockPath);
  const entries = readLaunchLedger(ledgerFile);
  const identified = entries.some(
    (entry) => entry.startedAt !== undefined || entry.startTime !== undefined,
  );
  if (!identified) {
    clearLaunchLedger(ledgerFile);
    return;
  }
  const os = hostOs();
  const claims = collapseLedgerClaims(entries);

  // SIGTERM phase: one snapshot decides every entry.
  const termSnapshot = phaseSnapshot(os, ledgerFile);
  const owned = termOwnedClaims(os, claims, termSnapshot);
  for (const entry of owned) os.killGroup(entry.pgid, "SIGTERM");
  if (owned.length === 0) {
    clearLaunchLedger(ledgerFile);
    return;
  }

  const deadline = Date.now() + REAP_GRACE_MS;
  while (
    Date.now() < deadline &&
    owned.some((entry) => os.isGroupAlive(entry.pgid))
  ) {
    sleepSync(REAP_POLL_MS);
  }

  // SIGKILL phase: one fresh snapshot re-proves every survivor.
  let killSnapshot: Map<number, OsProcess>;
  try {
    killSnapshot = phaseSnapshot(os, ledgerFile);
  } catch (error) {
    // Keep only the entries the SIGTERM phase proved owned: everything else
    // is resolved (gone, replaced or spared) and must not be re-judged.
    writeLaunchLedger(ledgerFile, owned);
    throw error;
  }
  killOwnedEntries(os, owned, killSnapshot);
  clearLaunchLedger(ledgerFile);
}
