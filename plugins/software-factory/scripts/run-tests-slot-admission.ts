/**
 * Host test-slot admission for the tests gate runner
 * (`scripts/run-tests.ts`): the parallel worker count one holder may run,
 * and waiting for a free slot before any test process spawns. A nested run
 * (an outer test process set `TEST_SLOT_HELD_ENV`) skips admission; a
 * slot-wait timeout exits 126 and records its holders at the declared
 * refusal path.
 *
 * When a multi-slot pool is active, slow suites (named suites other than
 * `FAST_SUITE`, matching `.factory/repo.yaml`'s `tier: slow` split) first
 * take one slot from `<slotDir>/slow` capped at `slots - 1`, leaving at
 * least one host slot unblocked by slow suites without increasing total
 * host concurrency or changing the claim file format.
 */
import os from "node:os";
import path from "node:path";
import { hostOs } from "../src/core/os/index.js";
import {
  acquireTestSlot,
  TEST_SLOT_HELD_ENV,
  TEST_SLOT_WAIT_ENV,
  TestSlotTimeoutError,
  testSlotCount,
  testSlotDir,
  testSlotWaitMs,
  workersPerSlot,
} from "../src/core/test-slots.js";
import type { SlotRelease } from "../src/core/test-slots-types.js";
import { GATE_CPUS_ENV } from "../src/kernel/gates-cpus.js";
import { GATE_DEADLINE_ENV } from "../src/kernel/gates-deadline.js";
import { recordSlotRefusal } from "./run-tests-slot-refusal.js";

/**
 * How long, in milliseconds, slot waiting lasts before the waiting line is
 * announced on stderr. Brief contention stays quiet, and a slot-wait
 * timeout's exceeded line stays first on stderr (the kernel keeps the first
 * stderr line as the 126 cause).
 */
const SLOT_WAIT_ANNOUNCE_MS = 10_000;

/**
 * Minimum wall time reserved for a queued run after it acquires a slot when
 * sizing the wait bound against an exported gate deadline (240s covers the
 * measured 6-worker fast-suite walls of 46s-241s so a gate does not exit 126
 * at 600s while enough wall remains, nor start too late to finish).
 */
export const SLOT_RUN_RESERVE_MS = 240_000;

/**
 * Hard cap on parallel test workers per slot. Two concurrent slots at 10
 * workers each oversubscribed this 20-thread (10-core) host (peak load 38.4,
 * paired fast wall 106.4-113.6s); capping at 6 keeps two slots at 12 workers
 * total (peak load 21.0, paired fast wall 85.5-85.6s, single idle 50.9s vs
 * 51.2s at 10), leaving headroom for other gates, agent turns, and each
 * worker's temp repo in tmpfs.
 */
export const MAX_TEST_WORKERS = 6;

/**
 * Positive finite number from an environment variable, or undefined when
 * absent, blank, or invalid.
 */
function positiveEnvNumber(
  env: NodeJS.ProcessEnv,
  name: string,
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The CPU budget exported by an outer gate, when it is a positive integer.
 */
function exportedWorkers(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[GATE_CPUS_ENV];
  if (raw === undefined) return undefined;
  const workers = Number(raw);
  return Number.isSafeInteger(workers) && workers > 0 ? workers : undefined;
}

/**
 * Parallel test workers. The cap is one slot's share of the cores, so a full
 * pool never oversubscribes the host; the gate's exported CPU budget can lower
 * it but never raise it. Also caps at `MAX_TEST_WORKERS` to prevent
 * concurrent slots and subprocess-heavy tests from oversubscribing the host
 * or exhausting small tmpfs.
 */
export function testWorkers(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = os.cpus().length,
): number {
  return Math.min(
    MAX_TEST_WORKERS,
    workersPerSlot(cpuCount, testSlotCount(env)),
    exportedWorkers(env) ?? Number.POSITIVE_INFINITY,
  );
}

/**
 * Slow-suite sub-pool cap: reserves one host slot for fast and focused runs
 * when the pool has more than one slot, and keeps 1 when the pool has 1.
 */
export function slowSlotCount(slots: number): number {
  return Math.max(1, slots - 1);
}

/**
 * Slot-wait budget for this runner: an explicit `FACTORY_SLOT_WAIT_SEC`
 * always wins; otherwise, when an outer gate exported
 * `FACTORY_GATE_DEADLINE_AT_MS`, wait up to the remaining gate wall minus
 * `SLOT_RUN_RESERVE_MS` (clamped at 0 so a free slot still claims immediately
 * while a full pool refuses as infra 126 instead of running out of time);
 * otherwise fall back to `testSlotWaitMs` (600s default).
 */
export function slotWaitBudgetMs(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): number {
  if (positiveEnvNumber(env, TEST_SLOT_WAIT_ENV) !== undefined) {
    return testSlotWaitMs(env);
  }
  const gateDeadlineAtMs = positiveEnvNumber(env, GATE_DEADLINE_ENV);
  if (gateDeadlineAtMs !== undefined) {
    return Math.max(0, gateDeadlineAtMs - nowMs - SLOT_RUN_RESERVE_MS);
  }
  return testSlotWaitMs(env);
}

/**
 * Effective sweep-plus-retry budget in seconds after slot admission returns:
 * clamps `suiteTimeoutSec` to the remaining time until
 * `FACTORY_GATE_DEADLINE_AT_MS` when set (floored at 0.001s so an already
 * expired deadline stays positive), so time spent waiting in the slot queue
 * is counted against the gate wall rather than resetting it.
 */
export function remainingSuiteTimeoutSec(
  suiteTimeoutSec: number,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): number {
  const gateDeadlineAtMs = positiveEnvNumber(env, GATE_DEADLINE_ENV);
  if (gateDeadlineAtMs === undefined) return suiteTimeoutSec;
  const remainingSec = Math.max(0.001, (gateDeadlineAtMs - nowMs) / 1000);
  return Math.min(suiteTimeoutSec, Number(remainingSec.toFixed(3)));
}

/**
 * Acquire one slot in `dir` within the shared `deadlineAt`, announcing once
 * after `SLOT_WAIT_ANNOUNCE_MS`. Clears the announce timer before returning
 * or throwing.
 */
async function acquireOneSlot(options: {
  dir: string;
  slots: number;
  deadlineAt: number;
  waitMessage: string;
  cancelled: () => boolean;
}): Promise<SlotRelease | undefined> {
  let waitAnnounce: NodeJS.Timeout | undefined;
  try {
    return await acquireTestSlot({
      dir: options.dir,
      slots: options.slots,
      hostOs: hostOs(),
      timeoutMs: Math.max(0, options.deadlineAt - Date.now()),
      cancelled: options.cancelled,
      onWait: () => {
        if (waitAnnounce !== undefined) return;
        waitAnnounce = setTimeout(() => {
          console.error(options.waitMessage);
        }, SLOT_WAIT_ANNOUNCE_MS);
      },
    });
  } finally {
    if (waitAnnounce !== undefined) clearTimeout(waitAnnounce);
  }
}

/**
 * Wait for and hold one host test slot, registering its release on every
 * exit path. Slow suites on a multi-slot pool first acquire a slot from
 * `<slotDir>/slow` capped at `slowSlotCount(slots)` so they cannot fill
 * every slot and starve fast or focused runs. Both waits share one
 * `slotWaitBudgetMs` deadline. Resolves undefined for a nested run, whose
 * outer process already holds the slot; a timeout releases any acquired
 * slow slot and exits 126 ahead of recording its holders; a cancelled wait
 * releases any acquired slow slot and exits 1.
 */
export async function acquireRunSlot(options: {
  slotRefusalPath: string | undefined;
  cancelled: () => boolean;
  isSlowSuite?: boolean;
}): Promise<SlotRelease | undefined> {
  if (process.env[TEST_SLOT_HELD_ENV]) return undefined;
  const slots = testSlotCount(process.env);
  const slotDir = testSlotDir(process.env);
  const deadlineAt = Date.now() + slotWaitBudgetMs(process.env);
  let releaseSlow: SlotRelease | undefined;
  let releaseSlot: SlotRelease | undefined;
  const releaseAll = (): void => {
    releaseSlot?.();
    releaseSlow?.();
  };
  try {
    if (options.isSlowSuite && slots > 1) {
      const slowSlots = slowSlotCount(slots);
      releaseSlow = await acquireOneSlot({
        dir: path.join(slotDir, "slow"),
        slots: slowSlots,
        deadlineAt,
        waitMessage: `tests gate: waiting for one of ${slowSlots} slow-suite host test slots`,
        cancelled: options.cancelled,
      });
      if (releaseSlow === undefined) {
        process.exit(1);
      }
    }
    releaseSlot = await acquireOneSlot({
      dir: slotDir,
      slots,
      deadlineAt,
      waitMessage: `tests gate: waiting for one of ${slots} host test slots`,
      cancelled: options.cancelled,
    });
  } catch (error) {
    releaseAll();
    if (error instanceof TestSlotTimeoutError) {
      const holderText =
        error.holders.length > 0 ? error.holders.join(", ") : error.message;
      console.error(`tests gate: test slot wait exceeded: ${holderText}`);
      if (options.slotRefusalPath)
        recordSlotRefusal(options.slotRefusalPath, error);
      process.exit(126);
    }
    throw error;
  }
  if (releaseSlot === undefined) {
    releaseAll();
    process.exit(1);
  }
  // Every exit path, including process.exit, frees the host slot before the slow slot.
  process.on("exit", releaseAll);
  return releaseAll;
}
