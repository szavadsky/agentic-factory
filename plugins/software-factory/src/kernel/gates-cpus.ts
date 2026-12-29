/** The CPU share a gate's lease leaves its command. */

import os from "node:os";
import type { LeaseResourceMinimum } from "../core/lease-store-types.js";
import { GATE_CPUS_ENV } from "../core/test-workers.js";
import type { SemaphoreLimits } from "./gates-types.js";

/**
 * The share of the host a declared resource minimum needs: its declared cores
 * or cpu percent of the host, floored at one. Undefined when the minimum
 * declares neither.
 */
export function gateCpuShare(
  minimum: LeaseResourceMinimum | undefined,
  totalCores: number = os.cpus().length,
): number | undefined {
  if (minimum === undefined) return undefined;
  const cores =
    minimum.cores !== undefined && minimum.cores > 0
      ? Math.floor(minimum.cores)
      : undefined;
  const cpuPercent =
    minimum.cpuPercent !== undefined && minimum.cpuPercent > 0
      ? minimum.cpuPercent
      : undefined;
  if (cores === undefined && cpuPercent === undefined) return undefined;
  return Math.max(
    1,
    cores ?? 0,
    Math.floor((totalCores * (cpuPercent ?? 0)) / 100),
  );
}

/**
 * The share a gate command may use: the declared minimum's share when one is
 * declared, else the host divided by the largest max among the semaphores it
 * holds, floored at one. Undefined when neither applies.
 */
export function gateCpuShareFor(
  minimum: LeaseResourceMinimum | undefined,
  maxSemaphore: number,
  totalCores: number = os.cpus().length,
): number | undefined {
  return (
    gateCpuShare(minimum, totalCores) ??
    (maxSemaphore >= 1
      ? Math.max(1, Math.floor(totalCores / maxSemaphore))
      : undefined)
  );
}

/**
 * The `FACTORY_GATE_CPUS` environment entry for a gate command. A gate holding
 * or needing nothing exports an explicit `undefined` so `runProcess` deletes
 * an inherited share instead of letting an enclosing gate's budget leak in.
 */
export function gateCpusEnv(
  names: readonly string[],
  semaphores: SemaphoreLimits | undefined,
  minimum?: LeaseResourceMinimum,
): Record<string, string | undefined> {
  let max = 0;
  if (semaphores !== undefined) {
    for (const name of names) max = Math.max(max, semaphores.limit(name) ?? 0);
  }
  const share = gateCpuShareFor(minimum, max);
  return { [GATE_CPUS_ENV]: share === undefined ? undefined : String(share) };
}
