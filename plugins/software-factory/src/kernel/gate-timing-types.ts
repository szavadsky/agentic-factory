/** Gate timing recorded on one check: run wall, queue wait and host speed. */

/** The timing details one gate check keeps, each absent when not recorded. */
export interface GateTiming {
  /** Gate command's own active run wall in milliseconds, excluding queue wait. */
  runMs?: number;
  /** Queue wait (command-internal and kernel lease waits) in ms, apart from run wall. */
  waitMs?: number;
  /** Host slowdown (>= 1) measured for this run. */
  hostSlowdown?: number;
}

/** Last recorded timing of one gate or suite, with its run wall present. */
export interface GateRunTiming {
  /** Gate command's own active run wall in milliseconds. */
  wallMs: number;
  /** Queue wait (command-internal and kernel lease waits) in ms, apart from run wall. */
  waitMs: number;
  /** Host slowdown (>= 1) measured for the run, when recorded. */
  hostSlowdown?: number;
}

/** Lowest and highest host slowdown across a set of gate runs. */
export interface HostSlowdownRange {
  min: number;
  max: number;
}
