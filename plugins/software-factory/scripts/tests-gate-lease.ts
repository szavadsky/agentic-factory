/**
 * Shared `tests-gate` lease acquisition for standalone gates
 * (`scripts/gates.ts`). Slow gate modes hold only `tests-gate-slow`; fast
 * modes hold only `tests-gate`. A gate already covered by either semaphore's
 * outer lease acquires nothing (returns undefined).
 *
 * Wait timeouts exit 126 so callers treat them as an infrastructure fault,
 * never a red gate.
 */
import {
  acquireLease,
  isSemaphoreCovered,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { testsGateWaitMs } from "../src/core/tests-gate.js";
import { resolveTestsGateLeases } from "../src/kernel/tests-gate-lease.js";

/**
 * Acquires the run's lane lease for a standalone gate process, or undefined
 * when an outer lease already covers either lane. Registers a synchronous
 * `exit` release so `process.exit()` paths free the lease and remove its temp
 * token file cleanly.
 */
export async function acquireTestsGateLease(options: {
  declaredIn: string;
  label: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  slow?: boolean;
}): Promise<Lease | undefined> {
  const env = options.env ?? process.env;
  const requests = resolveTestsGateLeases({
    declaredIn: options.declaredIn,
    env,
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
  });
  if (
    isSemaphoreCovered(requests.gate, { env }) ||
    isSemaphoreCovered(requests.slow, { env })
  ) {
    return undefined;
  }
  const semaphore = options.slow === true ? requests.slow : requests.gate;
  try {
    const lease = await acquireLease(
      {
        semaphores: [semaphore],
        priority: 0,
        waitLimitMs: testsGateWaitMs(env),
      },
      {
        env,
        inheritable: true,
        writeLeaseFile: true,
        signal: options.signal,
      },
    );
    process.on("exit", () => lease.releaseSync());
    return lease;
  } catch (error) {
    if (error instanceof LeaseWaitTimeoutError) {
      console.error(
        `${options.label}: ${semaphore.name} lease wait exceeded: ${error.message}`,
      );
      process.exit(126);
    }
    throw error;
  }
}
