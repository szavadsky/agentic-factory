/**
 * Shared gate lease acquisition for standalone gate runs (`scripts/gates.ts`).
 * A repo declaring the requested gate holds that gate's semaphores and
 * minimum; a gate already covered by an outer lease acquires nothing extra.
 * Repos with no such gate run without a lease.
 *
 * Lease wait timeouts and lease/config faults exit 126 so callers treat them
 * as infrastructure faults, never red gates.
 */
import {
  acquireLease,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { errorMessage } from "../src/core/text.js";
import { resolveGateLeaseRequest } from "./gate-lease-config.js";
import { gateLeaseTimeoutDetail, testsGateWaitMs } from "./gate-lease-env.js";
import {
  declaredGateRefusalPath,
  failGateAdmission,
} from "./run-tests-gate-refusal.js";

/**
 * Acquires a gate's lease for a standalone gate process, or undefined when
 * the repo declares no such gate. Registers a synchronous `exit` release so
 * `process.exit()` paths free the lease and remove its temp token file.
 */
export async function acquireTestsGateLease(options: {
  label: string;
  gateId?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  cwd?: string;
  refusalPath?: string;
}): Promise<Lease | undefined> {
  const env = options.env ?? process.env;
  const recordPath =
    options.refusalPath ??
    (process.env.FACTORY_TESTS_GATE_REFUSAL_PATH !== undefined
      ? declaredGateRefusalPath()
      : undefined);
  let names: string[] = [];
  try {
    const request = resolveGateLeaseRequest({
      gateId: options.gateId ?? "tests",
      env,
      ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    if (request === undefined) return undefined;
    names = request.semaphores.map((sem) => sem.name);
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
        onLeaseLost: (error) => {
          failGateAdmission({
            label: options.label,
            recordPath,
            detail: error.message,
            semaphores: names,
            timeoutMs: testsGateWaitMs(env),
            holders: [],
            exceeded: false,
          });
        },
      },
    );
    process.on("exit", () => lease.releaseSync());
    return lease;
  } catch (error) {
    if (error instanceof LeaseWaitTimeoutError) {
      const timeout = gateLeaseTimeoutDetail(error);
      failGateAdmission({
        label: options.label,
        recordPath,
        detail: timeout.detail,
        semaphores: names,
        timeoutMs: error.waitLimitMs,
        holders: timeout.holders,
        waitingFor: timeout.waitingFor,
        exceeded: true,
      });
    }
    failGateAdmission({
      label: options.label,
      recordPath,
      detail: errorMessage(error),
      semaphores: names,
      timeoutMs: testsGateWaitMs(env),
      holders: [],
      exceeded: false,
    });
  }
}
