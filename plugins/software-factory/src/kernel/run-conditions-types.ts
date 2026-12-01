/** What a test runner reports about the run behind one per-test runtime map. */

/** Turbo replayed a stored report; `unknown` when no runner reported it. */
export type RunCacheState = "hit" | "miss" | "unknown";

/** What the runner knows before the kernel counts the report's files. */
export interface GateRunConditions {
  cache: RunCacheState;
  /** Parallel test workers the run used; null when the report names none. */
  workers: number | null;
  /** Named suite the gate ran; null for a focused or unfiltered run. */
  suite: string | null;
}

/** Conditions recorded beside one per-test runtime map. */
export interface TestRunConditions extends GateRunConditions {
  /** Distinct test files the run's report covers. */
  fileCount: number;
}
