/**
 * Host test-slot admission for the tests gate runner
 * (`scripts/run-tests.ts`): the parallel worker count one holder may run,
 * and waiting for a free slot before any test process spawns. A nested run
 * (an outer test process set `TEST_SLOT_HELD_ENV`) skips admission; a
 * slot-wait timeout exits 126 and records its holders at the declared
 * refusal path.
 */
import os from "node:os";
import { hostOs } from "../src/core/os/index.js";
import {
  acquireTestSlot,
  TEST_SLOT_HELD_ENV,
  TestSlotTimeoutError,
  testSlotCount,
  testSlotDir,
  testSlotWaitMs,
  workersPerSlot,
} from "../src/core/test-slots.js";
import type { SlotRelease } from "../src/core/test-slots-types.js";
import { GATE_CPUS_ENV } from "../src/kernel/gates-cpus.js";
import { recordSlotRefusal } from "./run-tests-slot-refusal.js";

/**
 * How long, in milliseconds, slot waiting lasts before the waiting line is
 * announced on stderr. Brief contention stays quiet, and a slot-wait
 * timeout's exceeded line stays first on stderr (the kernel keeps the first
 * stderr line as the 126 cause).
 */
const SLOT_WAIT_ANNOUNCE_MS = 10_000;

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
 * Wait for and hold one host test slot, registering its release on every
 * exit path. Resolves undefined for a nested run, whose outer process
 * already holds the slot. The wait is bounded by `testSlotWaitMs` — the
 * shared bound the raw preload also uses, so concurrent runs wait
 * consistently regardless of how they are started — and a timeout exits
 * 126 ahead of recording its holders; a cancelled wait exits 1.
 */
export async function acquireRunSlot(options: {
  slotRefusalPath: string | undefined;
  cancelled: () => boolean;
}): Promise<SlotRelease | undefined> {
  if (process.env[TEST_SLOT_HELD_ENV]) return undefined;
  const slots = testSlotCount(process.env);
  let releaseSlot: SlotRelease | undefined;
  let waitAnnounce: NodeJS.Timeout | undefined;
  try {
    releaseSlot = await acquireTestSlot({
      dir: testSlotDir(process.env),
      slots,
      hostOs: hostOs(),
      timeoutMs: testSlotWaitMs(process.env),
      cancelled: options.cancelled,
      onWait: () => {
        if (waitAnnounce !== undefined) return;
        waitAnnounce = setTimeout(() => {
          console.error(
            `tests gate: waiting for one of ${slots} host test slots`,
          );
        }, SLOT_WAIT_ANNOUNCE_MS);
      },
    });
  } catch (error) {
    if (error instanceof TestSlotTimeoutError) {
      if (waitAnnounce !== undefined) clearTimeout(waitAnnounce);
      const holderText =
        error.holders.length > 0 ? error.holders.join(", ") : error.message;
      console.error(`tests gate: test slot wait exceeded: ${holderText}`);
      if (options.slotRefusalPath)
        recordSlotRefusal(options.slotRefusalPath, error);
      process.exit(126);
    }
    throw error;
  }
  if (waitAnnounce !== undefined) clearTimeout(waitAnnounce);
  if (releaseSlot === undefined) {
    process.exit(1);
  }
  // Every exit path, including process.exit, frees the slot.
  process.on("exit", releaseSlot);
  return releaseSlot;
}
