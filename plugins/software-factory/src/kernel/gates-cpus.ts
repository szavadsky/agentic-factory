/** The CPU share a gate's semaphores leave its command. */

import os from "node:os";
import type { Semaphores } from "../core/semaphores.js";

/** The environment variable a gate's runner reads as its worker budget. */
export const GATE_CPUS_ENV = "FACTORY_GATE_CPUS";

/**
 * The share of the host one gate command may use: its cores divided by the
 * largest max among the semaphores the gate holds, floored at one. A gate
 * holding no semaphore exports an explicit `undefined` so `runProcess` deletes
 * an inherited share instead of letting an enclosing gate's budget leak in.
 */
export function gateCpusEnv(
  names: readonly string[],
  semaphores: Semaphores | undefined,
): Record<string, string | undefined> {
  let max = 0;
  if (semaphores !== undefined) {
    for (const name of names) max = Math.max(max, semaphores.limit(name) ?? 0);
  }
  if (max === 0) return { [GATE_CPUS_ENV]: undefined };
  return {
    [GATE_CPUS_ENV]: String(Math.max(1, Math.floor(os.cpus().length / max))),
  };
}
