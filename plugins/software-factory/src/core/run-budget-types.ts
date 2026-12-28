/** Shapes for computed run budgets and shared wait records. */

/** One named part of a computed run limit, in display order. */
export interface RunBudgetPart {
  name: string;
  value: string;
}

/**
 * A limit for one run counted in run time, not a point on the clock. Every
 * process below it reads the same recorded waits, and a wait uses up none of
 * the budgets above it; the wait has a limit of its own.
 */
export interface RunBudget {
  version: 1;
  /** Allowed active run time in milliseconds. */
  limitMs: number;
  /** The computed parts that produced {@link limitMs}. */
  parts: RunBudgetPart[];
}

/** What a process enforces for one run budget: its limit and shared wait records. */
export interface RunBudgetWatch {
  /** Allowed active run time in milliseconds; recorded waits are excluded. */
  limitMs: number;
  /** Shared JSONL wait events written by processes below this run. */
  waitsPath?: string;
}

/** Wall and monotonic clock readings a run meter uses. */
export interface RunClock {
  now(): number;
  monotonic(): number;
}

/** Active run time and recorded waits for one budget holder. */
export interface RunWaitMeter {
  readonly waitsPath?: string;
  /** Recorded wait milliseconds since this meter started. */
  waitedMs(): number;
  /** Active run milliseconds since this meter started. */
  activeMs(): number;
  /** Active milliseconds left against an active limit. */
  remainingMs(limitMs: number): number;
  /** Wall-clock deadline for an active limit from now, assuming no further waits. */
  wallDeadlineMs(limitMs: number): number;
}
