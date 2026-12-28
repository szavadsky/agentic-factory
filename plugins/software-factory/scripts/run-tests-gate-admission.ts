/**
 * Admission for the tests gate runner: slow runs hold only `tests-gate-slow`
 * while fast and focused runs hold only `tests-gate`. A run already covered by
 * either semaphore's outer lease acquires nothing. One shared wait limit bounds
 * the lane wait; a timeout records its holders and exits 126, and a cancelled
 * wait exits 1.
 */
import {
  acquireLease,
  isSemaphoreCovered,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { gateLeaseHolders, testsGateWaitMs } from "../src/core/tests-gate.js";
import type { TestsGateLeaseRequests } from "../src/kernel/tests-gate-lease-types.js";
import { recordGateRefusal } from "./run-tests-gate-refusal.js";

/** How long, in milliseconds, waiting lasts before the notice is printed. */
const GATE_WAIT_ANNOUNCE_MS = 10_000;

/**
 * Acquires the single lease for one run when neither tests-gate lane covers
 * it; registers an exit release on success. Exits 126 on a wait timeout after
 * recording its holders, and exits 1 when cancelled.
 */
export async function acquireRunGateLease(options: {
  requests: TestsGateLeaseRequests;
  refusalPath: string | undefined;
  signal: AbortSignal;
  slow: boolean;
}): Promise<Lease | undefined> {
  const { gate, slow } = options.requests;
  if (
    isSemaphoreCovered(gate, { env: process.env }) ||
    isSemaphoreCovered(slow, { env: process.env })
  ) {
    return undefined;
  }
  if (options.signal.aborted) process.exit(1);
  const semaphore = options.slow ? slow : gate;
  let announce: NodeJS.Timeout | undefined;
  try {
    const lease = await acquireLease(
      {
        semaphores: [semaphore],
        priority: 0,
        waitLimitMs: testsGateWaitMs(process.env),
      },
      {
        env: process.env,
        inheritable: true,
        writeLeaseFile: true,
        signal: options.signal,
        onWait: () => {
          if (announce !== undefined) return;
          announce = setTimeout(() => {
            console.error(`tests gate: waiting for ${semaphore.name} lease`);
          }, GATE_WAIT_ANNOUNCE_MS);
        },
      },
    );
    process.on("exit", () => lease.releaseSync());
    return lease;
  } catch (error) {
    if (error instanceof LeaseAbortedError || options.signal.aborted) {
      process.exit(1);
    }
    if (error instanceof LeaseWaitTimeoutError) {
      const holders = gateLeaseHolders(error.status, [semaphore.name]);
      const detail = holders.length > 0 ? holders.join("; ") : error.message;
      console.error(
        `tests gate: ${semaphore.name} lease wait exceeded: ${detail}`,
      );
      if (options.refusalPath !== undefined) {
        recordGateRefusal(options.refusalPath, error, semaphore.name);
      }
      process.exit(126);
    }
    throw error;
  } finally {
    if (announce !== undefined) clearTimeout(announce);
  }
}
