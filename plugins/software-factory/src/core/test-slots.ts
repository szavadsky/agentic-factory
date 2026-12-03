/**
 * The host-wide pool of full test-run slots. The kernel's semaphores bind only
 * the gates it runs itself; a test run started by an agent or a person passes
 * through no semaphore, so concurrent runs each took a whole host's workers.
 * Every full run of `scripts/run-tests.ts` takes one slot here first, whoever
 * started it and in whichever process.
 *
 * A slot is a file `slot-<n>` holding `pid startTime`, created by hard-linking
 * a finished temp file so a reader never sees a half-written claim. A claim is
 * stale when its pid is gone or now names a different process (the OS start
 * time differs), which is how a SIGKILLed holder frees its slot.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SlotRelease, SlotRequest } from "./test-slots-types.js";

/** Overrides the slot count. */
export const TEST_SLOTS_ENV = "FACTORY_TEST_SLOTS";
/** Overrides the slot directory; tests set it to keep off the host pool. */
export const TEST_SLOT_DIR_ENV = "FACTORY_TEST_SLOT_DIR";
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

/** The effective slot count: a positive integer override, else the default. */
export function testSlotCount(env: NodeJS.ProcessEnv): number {
  const slots = Number(env[TEST_SLOTS_ENV]);
  return Number.isSafeInteger(slots) && slots > 0 ? slots : DEFAULT_SLOTS;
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

function claimText(request: SlotRequest): string {
  const pid = request.pid ?? process.pid;
  return `${pid} ${request.hostOs.processStartTime(pid) ?? "-"}`;
}

/** True when the claim's process is gone or is no longer the one that claimed. */
function isStale(claim: string, hostOs: SlotRequest["hostOs"]): boolean {
  // The start time is opaque and may hold spaces (darwin `ps lstart`), so
  // split at the first separator only.
  const separator = claim.indexOf(" ");
  const pid = Number(separator < 0 ? claim : claim.slice(0, separator));
  const start = separator < 0 ? undefined : claim.slice(separator + 1);
  if (!Number.isSafeInteger(pid) || pid <= 0 || start === undefined)
    return true;
  if (!hostOs.isProcessAlive(pid)) return true;
  const actual = hostOs.processStartTime(pid);
  return start !== "-" && actual !== undefined && actual !== start;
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
    if (holder !== undefined && !isStale(holder, request.hostOs)) {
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
 * ends the wait first. Reuses an existing slot held by the same `text` so
 * multiple workers of one invocation share a single slot.
 */
export async function acquireTestSlot(
  request: SlotRequest,
): Promise<SlotRelease | undefined> {
  fs.mkdirSync(request.dir, { recursive: true });
  const text = claimText(request);
  const pending = path.join(
    request.dir,
    `.claim-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(pending, text);
  try {
    let announced = false;
    for (;;) {
      if (request.cancelled?.()) return undefined;
      const file = tryClaim(request, pending, text);
      if (file !== undefined) {
        return () => {
          if (readClaim(file) === text) fs.rmSync(file, { force: true });
        };
      }
      if (!announced) request.onWait?.();
      announced = true;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    fs.rmSync(pending, { force: true });
  }
}
