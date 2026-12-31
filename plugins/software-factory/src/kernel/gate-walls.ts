/** The last recorded timings of each gate's own run, for the pack. */

import { checkGateTiming } from "./gate-timing.js";
import type { GateRunTiming } from "./gate-timing-types.js";
import { hasGateChecks } from "./test-runtimes.js";
import type { StepRecord } from "./types.js";

/**
 * Last recorded run timing per gate (check) name across gate records;
 * only a check's own timing (`runMs`, `waitMs`, and optional `hostSlowdown`) counts.
 */
export function gateTimings(
  records: readonly StepRecord[],
): Map<string, GateRunTiming> {
  const timings = new Map<string, GateRunTiming>();
  for (const rec of [...records].sort((a, b) => a.seq - b.seq)) {
    if (!hasGateChecks(rec)) continue;
    for (const check of rec.checks ?? []) {
      const timing = checkGateTiming(check);
      if (timing === undefined || timing.runMs === undefined) continue;
      timings.set(check.name, {
        wallMs: timing.runMs,
        waitMs: timing.waitMs ?? 0,
        ...(timing.hostSlowdown !== undefined
          ? { hostSlowdown: timing.hostSlowdown }
          : {}),
      });
    }
  }
  return timings;
}
