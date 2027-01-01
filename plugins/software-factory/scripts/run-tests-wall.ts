/**
 * Retry budget and gate-kill helpers for one tests gate run: retries draw from
 * what remains of the computed suite limit (never a fixed 120s cap), bounded
 * per file by the expected time of the retried case(s). A run cut by its limit
 * exits with `RUN_TIMEOUT_EXIT_CODE` so callers report it as cut, not red.
 */
import {
  expectedFileDurationMs,
  SAFETY_MARGIN,
  SUITE_OVERHEAD_MS,
} from "../src/core/suite-limit.js";
import type { TestDurations } from "../src/core/test-durations-types.js";
import { GATE_DEADLINE_ENV } from "../src/kernel/gates-deadline.js";

/** How far either side of the gate deadline the gate's kill is waited for. */
const GATE_KILL_WAIT_MS = 5_000;

/**
 * Expected active budget (ms) for retrying one file's timed-out case(s): the
 * larger of the file's normalized expected duration (or unknown default) and
 * the sum of the timed-out candidate durations observed in the sweep (the
 * retried cases run sequentially, so their durations add), scaled by the
 * suite's safety margin plus startup overhead.
 */
export function retryCaseBoundMs(options: {
  file: string;
  candidateDurationsMs: readonly (number | undefined)[];
  durations: TestDurations;
  hostSlowdown: number;
}): number {
  const expectedFileMs = expectedFileDurationMs(
    options.file,
    options.durations,
    options.hostSlowdown,
  );
  let candidateTotalMs = 0;
  for (const durationMs of options.candidateDurationsMs) {
    if (
      typeof durationMs === "number" &&
      Number.isFinite(durationMs) &&
      durationMs > 0
    ) {
      candidateTotalMs += durationMs;
    }
  }
  const expectedMs = Math.max(expectedFileMs, candidateTotalMs);
  return Math.ceil(expectedMs * SAFETY_MARGIN + SUITE_OVERHEAD_MS);
}

/**
 * Retry active budget in ms: the remaining computed run budget, optionally
 * bounded by the expected attempt time of the retried file/case(s).
 */
export function retryBudgetMsFor(
  remainingMs: number,
  expectedAttemptMs?: number,
): number {
  const remaining = Math.max(0, remainingMs);
  if (expectedAttemptMs === undefined || !Number.isFinite(expectedAttemptMs)) {
    return remaining;
  }
  return Math.min(remaining, Math.max(0, expectedAttemptMs));
}

/**
 * Called by a run its wall cut, before it exits. The kernel arms its kill
 * timer just after the deadline it exports, so exiting at that deadline could
 * report a red where the gate timed out: stay for the kill. A no-op when no
 * gate deadline is near.
 */
export async function awaitGateKill(): Promise<void> {
  const holdMs =
    Number(process.env[GATE_DEADLINE_ENV]) + GATE_KILL_WAIT_MS - Date.now();
  if (holdMs > 0 && holdMs < 2 * GATE_KILL_WAIT_MS) await Bun.sleep(holdMs);
}
