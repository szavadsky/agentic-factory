/**
 * Computes a test suite's run limit per run: expected durations of the
 * selected tests (each normalized by the host speed it ran under, then scaled
 * by this run's measured host speed), spread over the workers, with a safety
 * margin, room for repeats and startup overhead. A test with no recorded
 * duration counts with a generous default; no history is never a refusal.
 */
import {
  formatDurationSec,
  type RunBudget,
  type RunBudgetPart,
} from "./run-budget.js";
import type { SuiteLimit, SuiteLimitInput } from "./suite-limit-types.js";
import { normalizeTestFile } from "./test-durations.js";
import type { TestDurations } from "./test-durations-types.js";

export type { SuiteLimit, SuiteLimitInput } from "./suite-limit-types.js";

/** Generous default base duration for one unknown test file (60 seconds). */
export const UNKNOWN_TEST_DEFAULT_MS = 60_000;

/** Room for the sweep plus one repeat of timed-out or red cases (2x). */
export const REPEAT_ROOM = 2;

/** Safety margin over the expected loaded duration. */
export const SAFETY_MARGIN = 1.5;

/** Startup and collection overhead not proportional to test durations (30 s). */
export const SUITE_OVERHEAD_MS = 30_000;

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function clampSlowdown(hostSlowdown: number): number {
  return Number.isFinite(hostSlowdown) && hostSlowdown >= 1 ? hostSlowdown : 1;
}

function baseDurationMs(
  file: string,
  durations: TestDurations,
  unknownDefaultMs: number,
): { ms: number; recorded: boolean } {
  const record = durations.files[normalizeTestFile(file)];
  if (
    record === undefined ||
    !Number.isFinite(record.durationMs) ||
    record.durationMs <= 0
  ) {
    return { ms: unknownDefaultMs, recorded: false };
  }
  return {
    ms: record.durationMs / clampSlowdown(record.hostSlowdown),
    recorded: true,
  };
}

/**
 * Expected duration (ms) of one test file under `hostSlowdown`, normalized
 * from its recorded slowdown or falling back to `unknownDefaultMs`.
 */
export function expectedFileDurationMs(
  file: string,
  durations: TestDurations,
  hostSlowdown: number,
  unknownDefaultMs: number = UNKNOWN_TEST_DEFAULT_MS,
): number {
  const fallback = positiveOr(unknownDefaultMs, UNKNOWN_TEST_DEFAULT_MS);
  return (
    baseDurationMs(file, durations, fallback).ms * clampSlowdown(hostSlowdown)
  );
}

/**
 * Spreads durations over `workers` by placing the longest next on the least
 * loaded worker; the makespan is a lower-variance estimate than sum/workers
 * and never falls below the longest single test.
 */
function spreadOverWorkers(
  durationsMs: readonly number[],
  workers: number,
): number {
  const loads = Array.from({ length: workers }, () => 0);
  for (const duration of [...durationsMs].sort((a, b) => b - a)) {
    let least = 0;
    for (let i = 1; i < loads.length; i += 1) {
      if ((loads[i] ?? 0) < (loads[least] ?? 0)) least = i;
    }
    loads[least] = (loads[least] ?? 0) + duration;
  }
  return loads.reduce((max, load) => Math.max(max, load), 0);
}

/** Computes the run limit and its printable parts for one suite selection. */
export function computeSuiteLimit(input: SuiteLimitInput): SuiteLimit {
  const unknownDefaultMs = positiveOr(
    input.unknownDefaultMs,
    UNKNOWN_TEST_DEFAULT_MS,
  );
  const workers = Math.max(
    1,
    Number.isFinite(input.workers) ? Math.floor(input.workers) : 1,
  );
  const hostSlowdown =
    Number.isFinite(input.hostSlowdown) && input.hostSlowdown >= 1
      ? input.hostSlowdown
      : 1;
  const repeatRoom = Math.max(1, positiveOr(input.repeatRoom, REPEAT_ROOM));
  const safetyMargin = Math.max(
    1,
    positiveOr(input.safetyMargin, SAFETY_MARGIN),
  );
  const overheadMs = nonNegativeOr(input.overheadMs, SUITE_OVERHEAD_MS);

  const selectedFiles = [...new Set(input.tests.map(normalizeTestFile))].filter(
    (file) => file !== "",
  );
  let recorded = 0;
  let unknown = 0;
  const expectedDurations: number[] = [];
  for (const file of selectedFiles) {
    const { ms, recorded: hasRecord } = baseDurationMs(
      file,
      input.durations,
      unknownDefaultMs,
    );
    if (hasRecord) recorded += 1;
    else unknown += 1;
    expectedDurations.push(ms * hostSlowdown);
  }

  const expectedWallMs = spreadOverWorkers(expectedDurations, workers);
  const limitMs = Math.ceil(
    expectedWallMs * safetyMargin * repeatRoom + overheadMs,
  );

  const parts: RunBudgetPart[] = [
    { name: "selected", value: String(selectedFiles.length) },
    { name: "recorded", value: String(recorded) },
    { name: "unknown", value: String(unknown) },
    { name: "unknownDefault", value: formatDurationSec(unknownDefaultMs) },
    { name: "expected", value: formatDurationSec(expectedWallMs) },
    { name: "workers", value: String(workers) },
    { name: "hostSpeed", value: `${hostSlowdown.toFixed(2)}x` },
    { name: "safetyMargin", value: `${safetyMargin}x` },
    { name: "repeatRoom", value: `${repeatRoom}x` },
    { name: "overhead", value: formatDurationSec(overheadMs) },
  ];
  const budget: RunBudget = { version: 1, limitMs, parts };
  return {
    budget,
    selected: selectedFiles.length,
    recorded,
    unknown,
    expectedWallMs,
    limitMs,
  };
}
