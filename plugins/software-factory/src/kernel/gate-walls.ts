/** The last recorded wall of each gate's own run, for the pack. */

import { checkGateWallMs, hasGateChecks } from "./test-runtimes.js";
import type { StepRecord } from "./types.js";

/**
 * Last recorded wall in milliseconds per gate (check) name across gate
 * records; only a check's own `gateWallMs` counts.
 */
export function gateWalls(records: readonly StepRecord[]): Map<string, number> {
  const walls = new Map<string, number>();
  for (const rec of [...records].sort((a, b) => a.seq - b.seq)) {
    if (!hasGateChecks(rec)) continue;
    for (const check of rec.checks ?? []) {
      const wallMs = checkGateWallMs(check);
      if (wallMs !== undefined) walls.set(check.name, wallMs);
    }
  }
  return walls;
}
