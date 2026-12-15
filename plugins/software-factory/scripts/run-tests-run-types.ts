/**
 * Shapes shared by the tests gate runner and the module that runs one
 * `bun test` sweep under a seam.
 */

/** Everything one bun test run needs from the runner that owns it. */
export interface BunRunContext {
  /** The timings file the sweep updates; the retry does not. */
  timingsPath: string;
  /** Suite deadline in `performance.now()` ms; a run gets only what remains. May be `Infinity` for an unbounded run. */
  deadlineAt: number;
  /** Aborted when the runner is interrupted, killing the run's tree. */
  signal: AbortSignal;
}

/** The outcome of one bun test run. */
export interface BunRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}
