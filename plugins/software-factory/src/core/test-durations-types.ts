/** Shapes for persisted per-test durations used to compute suite limits. */

/** One test file's last observed duration and the host slowdown it ran under. */
export interface TestDurationRecord {
  /** Observed wall duration in milliseconds. */
  durationMs: number;
  /** Host slowdown (>= 1) measured when the duration was observed. */
  hostSlowdown: number;
}

/** The persisted duration history for one package checkout. */
export interface TestDurations {
  version: 1;
  /** Package-relative test file path to its last duration record. */
  files: Record<string, TestDurationRecord>;
}
