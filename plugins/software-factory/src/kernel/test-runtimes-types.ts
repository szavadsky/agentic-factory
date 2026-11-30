/** Per-test runtime snapshots and goal-start versus current comparisons. */

/** Passing per-test runtimes extracted from one recorded CTRF/JUnit gate run. */
export interface TestRuntimeRun {
  seq: number;
  iteration: number;
  step: string;
  /** Sum of recorded passing test durations in milliseconds. */
  totalMs: number;
  /** Number of passing tests with recorded runtimes. */
  testCount: number;
  /** Per-test duration in milliseconds, keyed by normalized test label. */
  tests: Record<string, number>;
}

/** One test row in the current-vs-goal-start comparison. */
export interface TestRuntimeDelta {
  name: string;
  goalStartMs: number | null;
  currentMs: number | null;
  deltaMs: number | null;
}

/** Goal-start versus current CTRF runtime comparison for the architect pack. */
export interface TestRuntimeComparison {
  goalStart: TestRuntimeRun;
  /** Latest head gate run joined with the latest tester run; null when neither ran after goal start. */
  current: TestRuntimeRun | null;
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
}
