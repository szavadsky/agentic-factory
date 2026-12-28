/** Shapes for persisted per-test and per-flow durations used to compute suite limits and e2e timing concerns. */

/** One test file's last observed duration and the host slowdown it ran under. */
export interface TestDurationRecord {
  /** Observed wall duration in milliseconds. */
  durationMs: number;
  /** Host slowdown (>= 1) measured when the duration was observed. */
  hostSlowdown: number;
}

/** One passing end-to-end flow sample recorded with its run's host slowdown. */
export interface FlowDurationSample {
  /** Observed wall duration in milliseconds. */
  durationMs: number;
  /** Host slowdown (>= 1) measured when the duration was observed. */
  hostSlowdown: number;
}

/** One passing end-to-end flow timing observation to record and check for slowdown. */
export interface FlowTimingObservation {
  /** Package-relative (or normalized) test file path. */
  file: string;
  /** Test case / user flow name. */
  name: string;
  /** Observed wall duration in milliseconds. */
  durationMs: number;
}

/** One end-to-end flow slowdown beyond the usual historical spread. */
export interface FlowSlowdownConcern {
  /** Flow identifier (`<normalizedFile> > <caseName>`). */
  flow: string;
  /** Observed wall duration in milliseconds. */
  durationMs: number;
  /** Measured host slowdown (>= 1) for this run. */
  hostSlowdown: number;
  /** Duration normalized by host slowdown (`durationMs / hostSlowdown`). */
  normalizedMs: number;
  /** Median normalized duration across prior samples, in milliseconds. */
  baselineMedianMs: number;
  /** Median absolute deviation across prior samples, in milliseconds. */
  baselineMadMs: number;
  /** Threshold normalized duration above which a slowdown concern is raised. */
  thresholdMs: number;
  /** Number of prior samples used to compute the baseline. */
  sampleCount: number;
}

/** The persisted duration history for one package checkout. */
export interface TestDurations {
  version: 1;
  /** Package-relative test file path to its last duration record. */
  files: Record<string, TestDurationRecord>;
  /** End-to-end flow (`<file> > <caseName>`) to recent passing samples. */
  flows?: Record<string, FlowDurationSample[]>;
}
