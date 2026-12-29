/** How many test workers one run may use on this host. */

import os from "node:os";

/** Overrides the exported CPU cap on workers for a test run. */
export const GATE_CPUS_ENV = "FACTORY_GATE_CPUS";
/**
 * How long a gate or raw test run waits for its lease before the wait itself is
 * an infrastructure fault. Holders end within their own run limits, so a longer
 * queue is one that never clears.
 */
export const DEFAULT_GATE_LEASE_WAIT_MS = 3_600_000;
/** Caps the workers a single test run may use. */
export const MAX_TEST_WORKERS = 6;

/**
 * Workers for one test run: the exported CPU cap when set, else half the
 * host's cores, clamped between two and the cap. Capacity follows the machine.
 */
function workersForRun(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = os.cpus().length,
): number {
  const exported = Number(env[GATE_CPUS_ENV]);
  const base =
    Number.isSafeInteger(exported) && exported > 0
      ? exported
      : Math.floor(cpuCount / 2);
  return Math.min(MAX_TEST_WORKERS, Math.max(2, base));
}

export { workersForRun as testWorkers };
