/**
 * The host-wide pool of full test-run slots. The kernel's semaphores bind only
 * the gates it runs itself; a test run started by an agent or a person passes
 * through no semaphore, so concurrent runs each took a whole host's workers.
 * Every full run of `scripts/run-tests.ts` takes one slot here first, whoever
 * started it and in whichever process.
 *
 * A slot is a file `slot-<n>` holding `<pid> <start token>`, created by
 * hard-linking a finished temp file so a reader never sees a half-written
 * claim. The token is deliberately the LEGACY token text
 * (`processStartTime`, or `-`), because runners still on the previous code
 * judge a claim by comparing that token, so a numeric-startedAt claim would
 * read as stale to them and oversubscribe the pool during rollout. This
 * reader instead judges from ONE snapshot per poll plus the token: a claim
 * is stale when its pid is proven dead (absent from the snapshot — or no
 * snapshot — AND `isProcessAlive` is defined and false), when a readable
 * token differs (the pid was reused — including all-digit Linux starttimes,
 * which are tokens, not epoch ms), or when the token is `-`/unreadable and
 * its claim file is older than two hours. Snapshot absence alone never
 * evicts: a snapshot can be incomplete (e.g. on macOS), so when the
 * liveness probe says the pid is alive or is unavailable, the token / aged
 * rule below decides instead. That is how a SIGKILLed holder frees its slot.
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
/** A claim with no usable start is stale only once its file is this old. */
const LEGACY_CLAIM_MAX_AGE_MS = 2 * 60 * 60 * 1000;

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

/** True when the claim file's mtime is older than the legacy-claim horizon. */
function isAgedClaim(file: string): boolean {
  try {
    return fs.statSync(file).mtimeMs < Date.now() - LEGACY_CLAIM_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/**
 * True when the claim is unparsable; when its pid is proven dead — absent
 * from the poll's snapshot (or no snapshot is available) AND
 * `isProcessAlive` is defined and false; when a readable start token differs
 * (the pid was reused — all-digit tokens are tokens, not epoch ms); or when
 * the token is `-`/unreadable and the claim file is older than two hours.
 * Snapshot absence alone never evicts: when the liveness probe says the pid
 * is alive (an incomplete snapshot, e.g. on macOS) or is unavailable, fall
 * through to the token compare / aged-`-` rule below.
 */
function isStale(
  file: string,
  claimTextValue: string,
  snapshot: Map<number, OsProcess> | undefined,
  request: SlotRequest,
): boolean {
  const claim = parseClaim(claimTextValue);
  if (claim === undefined) return true;
  if (
    (snapshot === undefined || !snapshot.has(claim.pid)) &&
    request.hostOs.isProcessAlive !== undefined &&
    !request.hostOs.isProcessAlive(claim.pid)
  ) {
    return true;
  }
  if (claim.token === "-") return isAgedClaim(file);
  const actual = request.hostOs.processStartTime?.(claim.pid);
  if (actual !== undefined) return actual !== claim.token;
  return isAgedClaim(file);
}

function readClaim(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The current holders, one line per held slot naming its claim file and
 * holder pid, for the timeout error. Unparsable claims still name their file.
 */
function currentHolders(request: SlotRequest): string[] {
  const holders: string[] = [];
  for (let index = 0; index < request.slots; index++) {
    const file = path.join(request.dir, `slot-${index}`);
    const claim = readClaim(file);
    if (claim === undefined) continue;
    const parsed = parseClaim(claim);
    holders.push(
      parsed === undefined
        ? `${file} held by an unknown pid`
        : `${file} held by pid ${parsed.pid}`,
    );
  }
  return holders;
}

/**
 * Sweeps orphaned `.claim-*` pending files whose writer pid is absent from
 * the snapshot (its writer died between writing the pending file and
 * linking it into a slot). The caller's own pending file is never swept.
 */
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

/**
 * Moves a stale claim aside. The rename is atomic, so one waiter wins; if the
 * file it moved is not the stale claim (another waiter reclaimed first and the
 * slot is fresh), the winner puts it back.
 */
function evict(file: string, expected: string, callerPid: number): void {
  const aside = `${file}.evicted-${callerPid}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (readClaim(aside) !== expected) {
    try {
      fs.linkSync(aside, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  fs.rmSync(aside, { force: true });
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
    if (readClaim(earlier) === text) {
      evict(file, text, process.pid);
      return earlier;
    }
  }
  for (let k = index + 1; k < request.slots; k++) {
    const later = path.join(request.dir, `slot-${k}`);
    if (readClaim(later) === text) {
      evict(later, text, process.pid);
    }
  }
  return file;
}

function findHeldSlot(request: SlotRequest, text: string): string | undefined {
  for (let index = 0; index < request.slots; index++) {
    const file = path.join(request.dir, `slot-${index}`);
    if (readClaim(file) === text) return file;
  }
  return undefined;
}

function claimOneSlot(
  request: SlotRequest,
  index: number,
  pending: string,
  text: string,
  snapshot: Map<number, OsProcess> | undefined,
): string | undefined {
  const file = path.join(request.dir, `slot-${index}`);
  for (;;) {
    try {
      fs.linkSync(pending, file);
      return request.shareClaim
        ? deduplicateClaim(request, index, file, text)
        : file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readClaim(file);
    if (request.shareClaim && holder === text) return file;
    if (holder !== undefined && !isStale(file, holder, snapshot, request)) {
      return undefined;
    }
    if (holder !== undefined) evict(file, holder, process.pid);
  }
}

/** Tries each slot once; returns the claimed slot file, if any. */
function tryClaim(
  request: SlotRequest,
  pending: string,
  text: string,
  snapshot: Map<number, OsProcess> | undefined,
): string | undefined {
  if (request.shareClaim) {
    const existing = findHeldSlot(request, text);
    if (existing !== undefined) return existing;
  }
  for (let index = 0; index < request.slots; index++) {
    const claimed = claimOneSlot(request, index, pending, text, snapshot);
    if (claimed !== undefined) return claimed;
  }
  return undefined;
}

/**
 * Waits for a free slot and takes it; resolves undefined when `cancelled`
 * ends the wait first, and throws `TestSlotTimeoutError` naming the current
 * holders when `timeoutMs` expires first. Reuses an existing slot held by
 * the same claim text so multiple workers of one invocation share a single
 * slot. Each poll judges every claim against one fresh snapshot.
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
      const file = tryClaim(request, pending, text, snapshot);
      if (file !== undefined) {
        const claim = text;
        return () => {
          if (readClaim(file) === claim) fs.rmSync(file, { force: true });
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
