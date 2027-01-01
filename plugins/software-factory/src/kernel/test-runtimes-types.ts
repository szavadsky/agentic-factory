/** Per-test runtime snapshots and goal-start versus current comparisons. */

import type { TestRunConditions } from "./run-conditions-types.js";

/** Wall budget one suite's gate run must fit, in milliseconds (five minutes). */
export const SUITE_BUDGET_MS = 300_000;

/** Why a goal-start and current pair was not compared. */
export interface TestRuntimeNoComparison {
  /** The goal-start run is a cache replay, not a real run, so it cannot anchor. */
  reason: "goal-start-cache-hit" | "conditions-differ";
  goalStart: TestRunConditions;
  current: TestRunConditions;
}

/** Passing per-test runtimes extracted from one recorded CTRF/JUnit gate run. */
export interface TestRuntimeRun {
  seq: number;
  iteration: number;
  step: string;
  /** The run record's directory name, the pointer to its full per-test list. */
  record: string;
  /** The tester record joined into this run; part of its per-test map lives there. Absent when no tester run was joined. */
  joinedRecord?: string;
  /** Sum of recorded passing test durations in milliseconds. */
  totalMs: number;
  /** Number of passing tests with recorded runtimes. */
  testCount: number;
  /** Per-test duration in milliseconds, keyed by normalized test label. */
  tests: Record<string, number>;
  /** The conditions the gate reported for this run and the report's file count. */
  conditions: TestRunConditions;
}

/** One test row in the current-vs-goal-start comparison. */
export interface TestRuntimeDelta {
  name: string;
  goalStartMs: number | null;
  currentMs: number | null;
  deltaMs: number | null;
}

/** Last recorded gate run timing of one named suite. */
export interface SuiteWall {
  /** Named suite the gate ran, from its recorded run conditions. */
  suite: string;
  /** Last recorded gate run wall in milliseconds, excluding wait time. */
  wallMs: number;
  /** Last recorded wait before the gate run in milliseconds. */
  waitMs: number;
  /** Optional slowdown factor attributed to the host for this run. */
  hostSlowdown?: number;
  /** Whether the last recorded wall exceeds SUITE_BUDGET_MS. */
  overBudget: boolean;
  /** Seq of the record carrying the last recorded wall. */
  seq: number;
}

/** Goal-start versus current CTRF runtime comparison for the architect pack. */
export interface TestRuntimeComparison {
  goalStart: TestRuntimeRun;
  /** Latest head gate run joined with the latest tester run; null when neither ran after goal start. */
  current: TestRuntimeRun | null;
  /** Set when both runs exist but their conditions differ; every delta is null. */
  noComparison?: TestRuntimeNoComparison;
  /** Number of tests present in both the goal-start and current runs. */
  sharedTestCount: number;
  /** Sum of goal-start runtimes for shared tests, in milliseconds. */
  sharedGoalStartMs: number;
  /** Sum of current runtimes for shared tests, in milliseconds. */
  sharedCurrentMs: number;
  /** Number of tests present only in the goal-start run. */
  onlyGoalStartCount: number;
  /** Number of tests present only in the current run. */
  onlyCurrentCount: number;
  /** Delta between shared current and goal-start runtimes, in milliseconds. */
  deltaMs: number | null;
  /** Percentage delta between shared current and goal-start runtimes. */
  deltaPct: number | null;
  rows: TestRuntimeDelta[];
  /** Last recorded wall per suite, sorted by suite; overBudget marks walls above SUITE_BUDGET_MS. */
  suiteWalls: SuiteWall[];
}
