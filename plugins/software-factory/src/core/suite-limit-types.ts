/** Shapes for computing a suite's run limit from recorded durations. */

import type { RunBudget } from "./run-budget-types.js";
import type { TestDurations } from "./test-durations-types.js";

/** Inputs to one suite limit computation. */
export interface SuiteLimitInput {
  /** Selected test files (package- or cwd-relative). */
  tests: readonly string[];
  /** Recorded per-test durations. */
  durations: TestDurations;
  /** Parallel workers the selected tests spread over. */
  workers: number;
  /** Measured host slowdown (>= 1) for this run. */
  hostSlowdown: number;
  /** Base duration of a test with no recorded duration (ms). */
  unknownDefaultMs?: number;
  /** Multiplier room for repeated timed-out cases. */
  repeatRoom?: number;
  /** Generous safety margin multiplier on the expected run. */
  safetyMargin?: number;
  /** Fixed startup/teardown overhead (ms). */
  overheadMs?: number;
}

/** One computed suite limit and the parts it was built from. */
export interface SuiteLimit {
  budget: RunBudget;
  /** Distinct selected test files. */
  selected: number;
  recorded: number;
  unknown: number;
  /** Expected wall of the selected tests spread over workers, host-scaled (ms). */
  expectedWallMs: number;
  /** Final active run limit (ms). */
  limitMs: number;
}
