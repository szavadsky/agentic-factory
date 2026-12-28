/** Machine-wide lease requests and acquisition for kernel turns and script work. */
import { currentLeaseTokens } from "../core/lease-context.js";
import { acquireLease } from "../core/lease-store.js";
import { MACHINE_LEASE_SCOPE } from "../core/lease-store-queue.js";
import type {
  Lease,
  LeaseSemaphoreRequest,
} from "../core/lease-store-types.js";
import { configuredSemaphoreLease } from "./semaphore-leases.js";
import { mergeSemaphoreDeclarations } from "./semaphores.js";
import type { TurnLeaseOptions } from "./turn-leases-types.js";
import type { KernelRuntime } from "./types.js";

/** A turn's queue wait bound; reaching it is an infrastructure fault. */
export const TURN_LEASE_WAIT_MS = 24 * 60 * 60 * 1000;

/** One lease request per semaphore among `names`, declared or implicit. */
export function turnLeaseRequests(
  runtime: KernelRuntime,
  names: readonly string[],
): LeaseSemaphoreRequest[] {
  const repoRoot =
    runtime.paths?.repoRoot ?? runtime.target?.root ?? process.cwd();
  const requests: LeaseSemaphoreRequest[] = [];
  let implicit: ReturnType<typeof mergeSemaphoreDeclarations> | undefined;
  for (const name of [...new Set(names)].sort()) {
    const declared = configuredSemaphoreLease(name, runtime.configs, repoRoot);
    if (declared !== undefined) {
      requests.push(declared);
      continue;
    }
    implicit ??= mergeSemaphoreDeclarations(runtime.configs);
    const declaration = implicit.declarations.find(
      (entry) => entry.name === name,
    );
    if (declaration === undefined) continue;
    requests.push({
      name: declaration.name,
      max: declaration.max,
      declaredIn: runtime.configs.files?.run ?? ".factory/run.yaml",
      scope: MACHINE_LEASE_SCOPE,
      ...(declaration.backpressure && declaration.backpressure.length > 0
        ? { backpressure: declaration.backpressure }
        : {}),
    });
  }
  return requests;
}

/** Acquires the machine-wide lease for a turn's semaphores, if any. */
export async function acquireTurnLease(
  runtime: KernelRuntime,
  names: readonly string[],
  options: TurnLeaseOptions = {},
): Promise<Lease | undefined> {
  const requests = turnLeaseRequests(runtime, names);
  if (requests.length === 0) return undefined;
  const outerTokens = currentLeaseTokens();
  return acquireLease(
    {
      semaphores: requests,
      priority: 0,
      waitLimitMs: options.waitMs ?? TURN_LEASE_WAIT_MS,
    },
    {
      writeLeaseFile: true,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.waitsPath !== undefined
        ? { waitsPath: options.waitsPath }
        : {}),
      ...(outerTokens.length > 0 ? { outerTokens: [...outerTokens] } : {}),
    },
  );
}
