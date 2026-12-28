/**
 * Shared gate lease acquisition for standalone gate runs (`scripts/gates.ts`).
 * A repo declaring a `tests` gate holds that gate's semaphores and minimum; a
 * gate already covered by an outer lease acquires nothing extra. Repos with no
 * such gate run without a lease.
 *
 * Wait timeouts exit 126 so callers treat them as an infrastructure fault,
 * never a red gate.
 */
import {
  acquireLease,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { resolveGateLeaseRequest } from "./gate-lease-config.js";
import { gateLeaseHolders, testsGateWaitMs } from "./gate-lease-env.js";

/**
 * Acquires the test gate lease for a standalone gate process, or undefined
 * when the repo declares no test gate. Registers a synchronous `exit` release
 * so `process.exit()` paths free the lease and remove its temp token file.
 */
export async function acquireTestsGateLease(options: {
  label: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  cwd?: string;
}): Promise<Lease | undefined> {
  const env = options.env ?? process.env;
  const request = resolveGateLeaseRequest({
    gateId: "tests",
    env,
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  if (request === undefined) return undefined;
  const names = request.semaphores.map((sem) => sem.name);
  try {
    const lease = await acquireLease(
      {
        semaphores: request.semaphores,
        ...(request.minimum !== undefined ? { minimum: request.minimum } : {}),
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
      const holders = gateLeaseHolders(error.status, names);
      const detail = holders.length > 0 ? holders.join("; ") : error.message;
      console.error(`${options.label}: lease wait exceeded: ${detail}`);
      process.exit(126);
    }
    throw error;
  }
}
