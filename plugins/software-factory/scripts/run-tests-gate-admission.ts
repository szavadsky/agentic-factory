/**
 * Admission for a test runner: take the configured test gate lease when the
 * repo declares one, releasing it on exit. A run already covered by an outer
 * lease acquires nothing extra. One shared wait limit bounds the wait; a
 * timeout or lease fault records its reason and exits 126, and a cancelled
 * wait exits 1.
 */
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { errorMessage } from "../src/core/text.js";
import { gateLeaseTimeoutDetail, testsGateWaitMs } from "./gate-lease-env.js";
import type { ResolvedGateLeaseRequest } from "./gate-lease-config.js";
import { failGateAdmission } from "./run-tests-gate-refusal.js";

/** How long, in milliseconds, waiting lasts before the notice is printed. */
const GATE_WAIT_ANNOUNCE_MS = 10_000;

/**
 * Acquires the run's gate lease when a request is configured; registers an
 * exit release on success. Exits 126 on a wait timeout or lease fault after
 * recording the reason, and exits 1 when cancelled.
 */
export async function acquireRunGateLease(options: {
  request: ResolvedGateLeaseRequest | undefined;
  refusalPath: string | undefined;
  signal: AbortSignal;
  label?: string;
}): Promise<Lease | undefined> {
  const request = options.request;
  if (request === undefined) return undefined;
  if (options.signal.aborted) process.exit(1);
  const label = options.label ?? "tests gate";
  const names = request.semaphores.map((sem) => sem.name);
  let announce: NodeJS.Timeout | undefined;
  try {
    const lease = await acquireLease(
      {
        semaphores: request.semaphores,
        ...(request.minimum !== undefined ? { minimum: request.minimum } : {}),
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
            console.error(`${label}: waiting for ${names.join(", ")} lease`);
          }, GATE_WAIT_ANNOUNCE_MS);
        },
        onLeaseLost: (error) => {
          failGateAdmission({
            label,
            recordPath: options.refusalPath,
            detail: error.message,
            semaphores: names,
            timeoutMs: testsGateWaitMs(process.env),
            holders: [],
            exceeded: false,
          });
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
      const timeout = gateLeaseTimeoutDetail(error);
      failGateAdmission({
        label,
        recordPath: options.refusalPath,
        detail: timeout.detail,
        semaphores: names,
        timeoutMs: error.waitLimitMs,
        holders: timeout.holders,
        waitingFor: timeout.waitingFor,
        exceeded: true,
      });
    }
    failGateAdmission({
      label,
      recordPath: options.refusalPath,
      detail: errorMessage(error),
      semaphores: names,
      timeoutMs: testsGateWaitMs(process.env),
      holders: [],
      exceeded: false,
    });
  } finally {
    if (announce !== undefined) clearTimeout(announce);
  }
}
