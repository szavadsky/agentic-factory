/** Shapes for a gate run budget computed from its test suite's durations. */

import type { HostSpeedMeasurement } from "../core/host-speed-types.js";
import type { RunBudget } from "../core/run-budget-types.js";

/** A computed gate run budget and the host speed measurement behind it. */
export interface ResolvedGateBudget {
  budget: RunBudget;
  /** Duration store this gate's budget was computed from. */
  durationsPath: string;
  /** Host speed measured for this run, handed down so the runner measures once. */
  hostSpeed?: HostSpeedMeasurement;
}
