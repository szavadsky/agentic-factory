/** Reading, merging and formatting gate run, queue wait and host speed. */

import type { CheckResult } from "../core/checks/types.js";
import type { GateTiming, HostSlowdownRange } from "./gate-timing-types.js";
import { wallMsOf } from "./record-time.js";
import { isTestRunConditions } from "./run-conditions.js";
import { SUITE_BUDGET_MS, type SuiteWall } from "./test-runtimes-types.js";
import type { StepRecord } from "./types.js";

/** Check-details key carrying one gate command's own wall in milliseconds. */
export const GATE_WALL_MS_DETAIL = "gateWallMs";
/** Check-details key carrying a gate run's queue wait in milliseconds. */
export const GATE_QUEUE_WAIT_MS_DETAIL = "gateQueueWaitMs";
/** Check-details key carrying the host slowdown (>= 1) a gate run measured. */
export const GATE_HOST_SLOWDOWN_DETAIL = "hostSlowdown";

function timingRecord(details: unknown): Record<string, unknown> | undefined {
  if (typeof details !== "object") return undefined;
  if (details === null) return undefined;
  return details as Record<string, unknown>;
}

function finiteAtLeast(
  details: unknown,
  key: string,
  min: number,
): number | undefined {
  const raw = timingRecord(details)?.[key];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= min
    ? raw
    : undefined;
}

/** Reads the gate run wall, queue wait and host slowdown from one details map. */
export function gateTimingOfDetails(details: unknown): GateTiming {
  const runMs = finiteAtLeast(details, GATE_WALL_MS_DETAIL, 0);
  const waitMs = finiteAtLeast(details, GATE_QUEUE_WAIT_MS_DETAIL, 0);
  const hostSlowdown = finiteAtLeast(details, GATE_HOST_SLOWDOWN_DETAIL, 1);
  return {
    ...(runMs !== undefined ? { runMs } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(hostSlowdown !== undefined ? { hostSlowdown } : {}),
  };
}

/** Serializes validated gate timing back under the check-detail keys. */
export function gateTimingDetails(details: unknown): Record<string, number> {
  const timing = gateTimingOfDetails(details);
  return {
    ...(timing.runMs === undefined
      ? {}
      : { [GATE_WALL_MS_DETAIL]: timing.runMs }),
    ...(timing.waitMs === undefined
      ? {}
      : { [GATE_QUEUE_WAIT_MS_DETAIL]: timing.waitMs }),
    ...(timing.hostSlowdown === undefined
      ? {}
      : { [GATE_HOST_SLOWDOWN_DETAIL]: timing.hostSlowdown }),
  };
}

/** Reads the timing recorded on one gate check. */
export function checkGateTiming(check: CheckResult): GateTiming {
  return gateTimingOfDetails(check.details);
}

/** One gate command's own recorded wall from the check details, if present. */
export function checkGateWallMs(check: CheckResult): number | undefined {
  return finiteAtLeast(check.details, GATE_WALL_MS_DETAIL, 0);
}

/** One gate check's recorded queue wait from its details, if present. */
export function checkGateWaitMs(check: CheckResult): number | undefined {
  return finiteAtLeast(check.details, GATE_QUEUE_WAIT_MS_DETAIL, 0);
}

/** One gate check's recorded host slowdown from its details, if present. */
export function checkGateHostSlowdown(check: CheckResult): number | undefined {
  return finiteAtLeast(check.details, GATE_HOST_SLOWDOWN_DETAIL, 1);
}

function checkSuite(check: CheckResult): string | null {
  const conditions = timingRecord(check.details)?.testRunConditions;
  if (!isTestRunConditions(conditions)) return null;
  return conditions.suite;
}

/** Suite wall timing for one gate check, when it ran a known test suite. */
export function suiteWallOf(
  rec: StepRecord,
  check: CheckResult,
  singleCheck: boolean,
): SuiteWall | undefined {
  const suite = checkSuite(check);
  if (suite === null) return undefined;
  const waitMs = checkGateWaitMs(check) ?? 0;
  const fallback =
    singleCheck && rec.reusedFrom === undefined
      ? Math.max(0, wallMsOf(rec) - waitMs)
      : undefined;
  const wallMs = checkGateWallMs(check) ?? fallback;
  if (wallMs === undefined) return undefined;
  const hostSlowdown = checkGateHostSlowdown(check);
  return {
    suite,
    wallMs,
    waitMs,
    ...(hostSlowdown === undefined ? {} : { hostSlowdown }),
    overBudget: wallMs > SUITE_BUDGET_MS,
    seq: rec.seq,
  };
}

/** Sum of queue waits recorded across one gate record's checks. */
export function recordGateWaitMs(rec: {
  checks?: readonly CheckResult[];
}): number {
  let waitMs = 0;
  for (const check of rec.checks ?? []) {
    waitMs += checkGateWaitMs(check) ?? 0;
  }
  return waitMs;
}

/** Host slowdowns recorded across one gate record's checks. */
export function recordGateHostSlowdowns(rec: {
  checks?: readonly CheckResult[];
}): number[] {
  const slowdowns: number[] = [];
  for (const check of rec.checks ?? []) {
    const slowdown = checkGateHostSlowdown(check);
    if (slowdown !== undefined) slowdowns.push(slowdown);
  }
  return slowdowns;
}

/** Lowest and highest host slowdown in `values`; absent when empty. */
export function hostSlowdownRange(
  values: readonly number[],
): HostSlowdownRange | undefined {
  if (values.length === 0) return undefined;
  let min = values[0]!;
  let max = min;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
}

/** Widens a slowdown range with another range, absent sides ignored. */
export function mergeHostSlowdownRange(
  a: HostSlowdownRange | undefined,
  b: HostSlowdownRange | undefined,
): HostSlowdownRange | undefined {
  if (!a) return b;
  if (!b) return a;
  return { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
}

/** Renders one host slowdown, or `unknown` when none was measured. */
export function formatHostSlowdown(slowdown: number | undefined): string {
  return slowdown === undefined ? "unknown" : `${slowdown.toFixed(2)}x`;
}

/** Renders the host slowdown range of an iteration, or `unknown`. */
export function formatHostSlowdownRange(
  range: HostSlowdownRange | undefined,
): string {
  if (!range) return "unknown";
  if (range.min === range.max) return formatHostSlowdown(range.min);
  return `${range.min.toFixed(2)}x–${range.max.toFixed(2)}x`;
}
