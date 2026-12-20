/**
 * The host-wide pool of full test-run slots. The kernel's semaphores bind only
 * the gates it runs itself; a test run started by an agent or a person passes
 * through no semaphore, so concurrent runs each took a whole host's workers.
 * Every full run of `scripts/run-tests.ts` takes one slot here first, whoever
 * started it and in whichever process.
 *
 * A slot is a file `slot-<n>` holding `<pid> <start token>`, created by
 * hard-linking a finished temp file so a reader never sees a half-written
 * claim. The token stays the legacy `processStartTime` text (or `-`) so
 * older runners can still compare it. A claim is stale only when its
 * holder is proven gone (`isProcessAlive` says false) or its pid was reused
 * (a readable start token differs). A tokenless `-` claim, an unparsable or
 * unreadable claim, and a claim whose start token cannot be read right now
 * are never evicted on age or uncertainty: they keep the slot occupied until
 * proof of exit or reuse, and an uncertain wait is bounded by the caller's
 * timeout naming the current holders. One hidden per-slot marker serializes
 * waiters reclaiming the same stale claim, so competing reclaimers cannot
 * displace a fresh winner. A claimant that links while a reclaimer holds
 * that marker yields and retries instead of proceeding, so a restore
 * landing after its link cannot leave it believing it holds a slot another
 * claim was restored over.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SlotRelease, SlotRequest } from "./test-slots-types.js";
import type { OsProcess } from "./os/types.js";

/** Overrides the slot count. */
const TEST_SLOTS_ENV = "FACTORY_TEST_SLOTS";
/** Overrides the slot directory; tests set it to keep off the host pool. */
const TEST_SLOT_DIR_ENV = "FACTORY_TEST_SLOT_DIR";
/**
 * Bounds the admission wait, in seconds, for both the runner and the raw
 * `bun test` preload.
 */
export const TEST_SLOT_WAIT_ENV = "FACTORY_SLOT_WAIT_SEC";
/**
 * Set by an outer run (a test process): a runner or raw `bun test` it spawns
 * is nested and skips admission, since its parent already holds the capacity
 * it would wait for.
 */
export const TEST_SLOT_HELD_ENV = "FACTORY_TEST_SLOT_HELD";
/**
 * Set by `scripts/run-tests.ts` on the `bun test` process it spawns: the
 * runner already holds a slot, so the preload skips admission and sets
 * `TEST_SLOT_HELD_ENV` for its test workers.
 */
export const TEST_SLOT_RUNNER_ENV = "FACTORY_TEST_SLOT_RUNNER";

/** The `tests-gate` semaphore's max in `.factory/repo.yaml`. */
const DEFAULT_SLOTS = 2;
const POLL_MS = 250;
/** Attempts a waiter makes to take a slot's reclaim marker before backing off. */
const EVICT_ATTEMPTS = 4;

/**
 * Thrown by `acquireTestSlot` when `timeoutMs` expires with every slot held.
 * The message names each current holder by claim file and pid; `holders`
 * carries the same lines for programmatic use.
 */
export class TestSlotTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly holders: readonly string[];

  constructor(timeoutMs: number, holders: readonly string[]) {
    super(
      `test slot wait timed out after ${timeoutMs} ms; holders: ${holders.length > 0 ? holders.join("; ") : "none recorded"}`,
    );
    this.name = "TestSlotTimeoutError";
    this.timeoutMs = timeoutMs;
    this.holders = holders;
  }
}

/** The effective slot count: a positive integer override, else the default. */
export function testSlotCount(env: NodeJS.ProcessEnv): number {
  const slots = Number(env[TEST_SLOTS_ENV]);
  return Number.isSafeInteger(slots) && slots > 0 ? slots : DEFAULT_SLOTS;
}

/** The default admission wait bound, in milliseconds. */
const DEFAULT_SLOT_WAIT_MS = 600_000;

/** The admission wait bound: a positive finite override in seconds, else the default. */
export function testSlotWaitMs(env: NodeJS.ProcessEnv): number {
  const seconds = Number(env[TEST_SLOT_WAIT_ENV]);
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_SLOT_WAIT_MS;
}

/** Workers one holder may run: an equal share of the cores, at least one. */
export function workersPerSlot(cpus: number, slots: number): number {
  return Math.max(1, Math.floor(cpus / slots));
}

/** The per-user slot directory, unless the environment names one. */
export function testSlotDir(env: NodeJS.ProcessEnv): string {
  const override = env[TEST_SLOT_DIR_ENV];
  if (override) return path.resolve(override);
  const state =
    env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(state, "factory", "test-slots");
}

/** One snapshot indexed by pid; undefined when the host cannot read its table. */
function processSnapshot(
  request: SlotRequest,
): Map<number, OsProcess> | undefined {
  const table = request.hostOs.processes();
  if (table === undefined) return undefined;
  const byPid = new Map<number, OsProcess>();
  for (const proc of table) byPid.set(proc.pid, proc);
  return byPid;
}

/** The claim this invocation writes: `<pid> <legacy start token>`. */
function claimText(request: SlotRequest, pid: number): string {
  return `${pid} ${request.hostOs.processStartTime?.(pid) ?? "-"}`;
}

/** A parsed claim: the holder pid and everything after the first separator. */
interface ParsedClaim {
  pid: number;
  token: string;
}

/**
 * Parses `pid token` (the token may hold spaces: darwin `ps lstart`), so
 * split at the first separator only. A trailing newline is not part of it.
 */
function parseClaim(claim: string): ParsedClaim | undefined {
  const separator = claim.indexOf(" ");
  if (separator < 0) return undefined;
  const pid = Number(claim.slice(0, separator));
  const token = claim.slice(separator + 1).replace(/[\r\n]+$/, "");
  if (!Number.isSafeInteger(pid) || pid <= 0 || token === "") return undefined;
  return { pid, token };
}

/**
 * True only when the claim is proven dead or reused: the liveness probe says
 * its pid is gone, or a readable start token differs from the recorded one
 * (all-digit tokens are tokens, not epoch ms). Unparsable claims, tokenless
 * `-` claims, and claims whose start token cannot be read right now are never
 * stale: age and uncertainty keep the slot occupied until exit or reuse is
 * proven, bounded by the caller's timeout and holder evidence.
 */
function isStale(claimTextValue: string, request: SlotRequest): boolean {
  const claim = parseClaim(claimTextValue);
  if (claim === undefined) return false;
  if (
    request.hostOs.isProcessAlive !== undefined &&
    !request.hostOs.isProcessAlive(claim.pid)
  ) {
    return true;
  }
  if (claim.token === "-") return false;
  const actual = request.hostOs.processStartTime?.(claim.pid);
  return actual !== undefined && actual !== claim.token;
}

/** One claim-file read: absent, temporarily unreadable, or its text. */
type ClaimRead =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "text"; text: string };

function readClaimState(file: string): ClaimRead {
  try {
    return { kind: "text", text: fs.readFileSync(file, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable" };
  }
}

/** A readable claim's text; absent or unreadable claims read as undefined. */
function claimTextAt(file: string): string | undefined {
  const read = readClaimState(file);
  return read.kind === "text" ? read.text : undefined;
}

/** Current holder lines for the timeout error, one per held slot. */
function currentHolders(request: SlotRequest): string[] {
  const holders: string[] = [];
  for (let index = 0; index < request.slots; index++) {
    const file = path.join(request.dir, `slot-${index}`);
    const read = readClaimState(file);
    if (read.kind === "absent") continue;
    if (read.kind === "unreadable") {
      holders.push(`${file} held by an unknown pid (unreadable claim)`);
      continue;
    }
    const parsed = parseClaim(read.text);
    holders.push(
      parsed === undefined
        ? `${file} held by an unknown pid`
        : `${file} held by pid ${parsed.pid}`,
    );
  }
  return holders;
}

/** Sweeps orphaned `.claim-*` pending files whose writer is absent from the
 * snapshot, never the caller's own pending file. */
function sweepOrphanClaims(
  dir: string,
  snapshot: Map<number, OsProcess> | undefined,
  keepFile: string,
): void {
  if (snapshot === undefined) return;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^\.claim-(\d+)-/.exec(name);
    if (match === null) continue;
    const file = path.join(dir, name);
    if (file === keepFile) continue;
    const writerPid = Number(match[1]);
    if (snapshot.has(writerPid)) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A racing sweep or a locked pending file is not this waiter's claim.
    }
  }
}

/** The hidden per-slot marker that serializes waiters reclaiming one stale claim. */
function evictMarkerPath(file: string): string {
  return path.join(path.dirname(file), `.evict-${path.basename(file)}`);
}

/** A unique sibling path a file can be renamed aside to before it is judged. */
function asidePath(file: string, tag: string): string {
  return path.join(
    path.dirname(file),
    `.${tag}-${path.basename(file)}-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
}

/** True when both paths currently name the same file (the same hard link). */
function isSameFile(first: string, second: string): boolean {
  try {
    const firstStat = fs.statSync(first, { bigint: true });
    const secondStat = fs.statSync(second, { bigint: true });
    return firstStat.dev === secondStat.dev && firstStat.ino === secondStat.ino;
  } catch {
    return false;
  }
}

/** Restores a file moved aside; ENOENT loses the restore without throwing.
 * An occupied destination is replaced because the moved file held it first. */
function restoreMoved(moved: string, destination: string): boolean {
  try {
    fs.linkSync(moved, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EEXIST") throw error;
    try {
      fs.renameSync(moved, destination);
    } catch (renameError) {
      const renameCode = (renameError as NodeJS.ErrnoException).code;
      if (
        !["ENOENT", "EEXIST", "EPERM", "EISDIR", "ENOTDIR"].includes(
          renameCode ?? "",
        )
      )
        throw renameError;
      return false;
    }
    return true;
  }
  fs.rmSync(moved, { force: true });
  return true;
}

/** Removes a marker left by a dead or reused reclaimer without displacing a fresh one. */
function clearStaleMarker(marker: string, staleText: string): boolean {
  const aside = asidePath(marker, "evicted");
  try {
    fs.renameSync(marker, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (claimTextAt(aside) !== staleText) {
    return restoreMoved(aside, marker) ? false : !fs.existsSync(aside);
  }
  fs.rmSync(aside, { force: true });
  return true;
}

/** Clears a proven-dead marker and reports whether evict should retry. */
function clearDeadMarker(marker: string, request: SlotRequest): boolean {
  const held = readClaimState(marker);
  if (held.kind === "absent") return true;
  if (held.kind === "unreadable") return false;
  return isStale(held.text, request) && clearStaleMarker(marker, held.text);
}

/** Removes our own marker only while it is still the inode we linked. */
function releaseMarker(marker: string, pendingMarker: string): void {
  if (isSameFile(marker, pendingMarker)) fs.rmSync(marker, { force: true });
}

/** Reclaims a stale slot by moving it aside and judging only the moved
 * file; a fresh claim that landed meanwhile is restored, never deleted. */
function reclaimStaleSlot(file: string, expected: string): boolean {
  const current = readClaimState(file);
  if (current.kind !== "text" || current.text !== expected) return false;
  const aside = asidePath(file, "reclaimed");
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (claimTextAt(aside) !== expected) {
    restoreMoved(aside, file);
    return false;
  }
  fs.rmSync(aside, { force: true });
  return true;
}

/** Reclaims a stale claim. A per-slot marker admits one reclaimer, verified by
 * inode before the slot is touched; dead holders' markers are cleared. */
function evict(
  file: string,
  expected: string,
  callerText: string,
  request: SlotRequest,
): boolean {
  const marker = evictMarkerPath(file);
  const pendingMarker = path.join(
    request.dir,
    `.evict-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(pendingMarker, callerText);
  try {
    for (let attempt = 0; attempt < EVICT_ATTEMPTS; attempt++) {
      try {
        fs.linkSync(pendingMarker, marker);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!clearDeadMarker(marker, request)) return false;
        continue;
      }
      try {
        if (!isSameFile(marker, pendingMarker)) return false;
        return reclaimStaleSlot(file, expected);
      } finally {
        releaseMarker(marker, pendingMarker);
      }
    }
    return false;
  } finally {
    fs.rmSync(pendingMarker, { force: true });
  }
}

/**
 * Keeps only the lowest-indexed slot if two workers of the same invocation
 * claimed different slots concurrently during startup.
 */
function deduplicateClaim(
  request: SlotRequest,
  index: number,
  file: string,
  text: string,
): string {
  for (let j = 0; j < index; j++) {
    const earlier = path.join(request.dir, `slot-${j}`);
    if (claimTextAt(earlier) === text) {
      evict(file, text, text, request);
      return earlier;
    }
  }
  for (let k = index + 1; k < request.slots; k++) {
    const later = path.join(request.dir, `slot-${k}`);
    if (claimTextAt(later) === text) {
      evict(later, text, text, request);
    }
  }
  return file;
}

function findHeldSlot(request: SlotRequest, text: string): string | undefined {
  for (let index = 0; index < request.slots; index++) {
    const file = path.join(request.dir, `slot-${index}`);
    if (claimTextAt(file) === text) return file;
  }
  return undefined;
}

/**
 * Confirms a just-linked claim holds only while the slot still names the
 * pending inode and no reclaimer is mid-restore. A reclaimer holds the
 * per-slot marker from before it renames the stale claim aside until after
 * any restore of a fresh claim, so a live marker means this link may yet be
 * restored over and the caller must yield. A proven-dead marker is cleared
 * and the check repeats. False means the caller yields and retries.
 */
function confirmLinkedClaim(
  request: SlotRequest,
  pending: string,
  file: string,
): boolean {
  const marker = evictMarkerPath(file);
  for (let attempt = 0; attempt < EVICT_ATTEMPTS; attempt++) {
    if (!isSameFile(file, pending)) return false;
    const held = readClaimState(marker);
    if (held.kind === "absent") return isSameFile(file, pending);
    if (held.kind === "unreadable") return false;
    if (!isStale(held.text, request)) return false;
    if (!clearDeadMarker(marker, request)) return false;
  }
  return false;
}

/**
 * Settles a just-linked claim: a confirmed link proceeds (deduped when
 * shareClaim); an unconfirmed link is unlinked only while the slot still
 * names our inode with our text, then yields undefined.
 */
function settleLinkedClaim(
  request: SlotRequest,
  index: number,
  pending: string,
  file: string,
  text: string,
): string | undefined {
  if (confirmLinkedClaim(request, pending, file)) {
    return request.shareClaim
      ? deduplicateClaim(request, index, file, text)
      : file;
  }
  if (isSameFile(file, pending) && claimTextAt(file) === text)
    fs.rmSync(file, { force: true });
  return undefined;
}

function claimOneSlot(
  request: SlotRequest,
  index: number,
  pending: string,
  text: string,
): string | undefined {
  const file = path.join(request.dir, `slot-${index}`);
  for (;;) {
    try {
      fs.linkSync(pending, file);
      return settleLinkedClaim(request, index, pending, file, text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readClaimState(file);
    if (holder.kind === "absent") return undefined;
    if (holder.kind === "unreadable") return undefined;
    if (request.shareClaim && holder.text === text) return file;
    if (!isStale(holder.text, request)) return undefined;
    if (!evict(file, holder.text, text, request)) return undefined;
  }
}

/** Tries each slot once; returns the claimed slot file, if any. */
function tryClaim(
  request: SlotRequest,
  pending: string,
  text: string,
): string | undefined {
  if (request.shareClaim) {
    const existing = findHeldSlot(request, text);
    if (existing !== undefined) return existing;
  }
  for (let index = 0; index < request.slots; index++) {
    const claimed = claimOneSlot(request, index, pending, text);
    if (claimed !== undefined) return claimed;
  }
  return undefined;
}

/**
 * Waits for a free slot and takes it; resolves undefined when `cancelled`
 * ends the wait first, and throws `TestSlotTimeoutError` naming the current
 * holders when `timeoutMs` expires first. Reuses an existing slot held by
 * the same claim text so multiple workers of one invocation share a single
 * slot. Each poll sweeps orphan claims from one fresh snapshot and judges
 * every holder by proof.
 */
export async function acquireTestSlot(
  request: SlotRequest,
): Promise<SlotRelease | undefined> {
  fs.mkdirSync(request.dir, { recursive: true });
  const pid = request.pid ?? process.pid;
  const pending = path.join(
    request.dir,
    `.claim-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  const deadline =
    request.timeoutMs === undefined
      ? undefined
      : Date.now() + request.timeoutMs;
  try {
    const text = claimText(request, pid);
    fs.writeFileSync(pending, text);
    let announced = false;
    for (;;) {
      if (request.cancelled?.()) return undefined;
      const snapshot = processSnapshot(request);
      sweepOrphanClaims(request.dir, snapshot, pending);
      const file = tryClaim(request, pending, text);
      if (file !== undefined) {
        const claim = text;
        return () => {
          if (claimTextAt(file) === claim) fs.rmSync(file, { force: true });
        };
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new TestSlotTimeoutError(
          request.timeoutMs as number,
          currentHolders(request),
        );
      }
      if (!announced) request.onWait?.();
      announced = true;
      const waitMs =
        deadline === undefined
          ? POLL_MS
          : Math.min(POLL_MS, Math.max(1, deadline - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  } finally {
    fs.rmSync(pending, { force: true });
  }
}
