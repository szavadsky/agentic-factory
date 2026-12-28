/** How many test workers one run may use on this host. */

import os from "node:os";

/** Overrides the exported CPU cap on workers for a test run. */
export const GATE_CPUS_ENV = "FACTORY_GATE_CPUS";
/** Caps the workers a single test run may use. */
export const MAX_TEST_WORKERS = 6;

/**
 * Workers for one test run: the exported CPU cap when set, else half the
 * host's cores, clamped between two and the cap. Capacity follows the machine;
 * no test-slot pool narrows it further.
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
