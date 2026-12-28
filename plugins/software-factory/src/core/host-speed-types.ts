/**
 * Public types for measuring host speed (process start, disk write, git commit)
 * and re-measuring after a timeout.
 */

/** One measured operation kind in a host speed sample. */
export type HostSpeedOperation = "processStart" | "diskWrite" | "gitCommit";

/** Measured timing and slowdown ratio for one key operation. */
export interface OperationTiming {
  /** Median elapsed duration in milliseconds across the sample iterations. */
  medianMs: number;
  /** Individual elapsed durations in milliseconds. */
  samplesMs: number[];
  /** Reference duration in milliseconds for this operation on an unloaded host. */
  baselineMs: number;
  /** Measured slowdown relative to baseline, never below 1. */
  slowdown: number;
}

/** Result of measuring the host's key test operations under current load. */
export interface HostSpeedMeasurement {
  /** Overall slowdown factor: max across measured operations, never below 1. */
  slowdown: number;
  /** Total wall time spent taking the measurement, in milliseconds. */
  elapsedMs: number;
  /** ISO timestamp when the measurement finished. */
  measuredAt: string;
  /** Per-operation timings that produced {@link slowdown}. */
  operations: Record<HostSpeedOperation, OperationTiming>;
}

/** Reference baseline durations (ms) for computing per-operation slowdown. */
export type HostSpeedBaselines = Record<HostSpeedOperation, number>;

/** Primitives for measuring host speed; tests inject fakes for deterministic checks. */
export interface HostSpeedProbe {
  /** Spawns a short-lived process and returns when it exits. */
  processStart(): Promise<void>;
  /** Writes a small file and flushes it to disk (fsync). */
  diskWrite(): Promise<void>;
  /** Creates a git commit in a scratch repo. */
  gitCommit(): Promise<void>;
}

/** Options for measuring host speed. */
export interface MeasureHostSpeedOptions {
  /** Number of timed iterations per operation (default 3). */
  iterations?: number;
  /** Reference baselines in ms (defaults to DEFAULT_HOST_SPEED_BASELINES). */
  baselines?: Partial<HostSpeedBaselines>;
  /** Custom probe implementations (defaults to real process, fsync, and git probes). */
  probe?: HostSpeedProbe;
  /** Scratch directory root for real probes (defaults to os.tmpdir()). */
  scratchRoot?: string;
  /** High-resolution monotonic clock returning ms (defaults to performance.now). */
  now?: () => number;
  /** Wall clock returning epoch ms (defaults to Date.now). */
  wallNow?: () => number;
}

/** Caches a host speed measurement and invalidates it after a timeout. */
export interface HostSpeedTracker {
  /** Returns the current measurement, measuring on first call or after a timeout. */
  current(): Promise<HostSpeedMeasurement>;
  /** Marks the current measurement stale so the next `current()` call re-measures. */
  recordTimeout(): void;
  /** Forces a fresh measurement immediately and updates the cached result. */
  remeasure(): Promise<HostSpeedMeasurement>;
}
