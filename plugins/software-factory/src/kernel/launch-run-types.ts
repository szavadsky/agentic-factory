/** The launch's two mutable records: the goal run and one iteration's run. */

import type { BoundaryResult } from "./boundary.js";
import type { DispatchResult, DrainedEpic } from "./dispatch.js";
import type { FrontResult } from "./front.js";
import type { Hold, Steer } from "./mailbox.js";
import type { SteerPmRun } from "./pm.js";
import type { DrainController } from "./signals.js";
import type {
  Cause,
  GoalDecision,
  KernelRuntime,
  State,
  StepRecord,
} from "./types.js";

export type LaunchEnded =
  | "infra"
  | "cancelled"
  | "promote"
  | "stop-file"
  | "launch-bound";

export interface GoalRun {
  runtime: KernelRuntime;
  signals: DrainController;
  store: KernelRuntime["store"];
  relaunch: boolean;
  iterations: number;
  loopIndex: number;
  /** Parallel epic consults started this launch; each spends one unit of `limits.iterations` beside the goal iterations. */
  parallelConsults: number;
  resumeForcedOff: boolean;
  launchStartedAt: number;
  launchSeqAfter: number;
  sleep?: (ms: number) => Promise<void>;
  lastSummary?: string;
  ended?: LaunchEnded;
  stopCause?: Cause;
  recoveredRecords: number;
  /**
   * The drains the last dispatch left, for the next boundary pack. Unset on a
   * relaunch, where `prepareIteration` reads the dispatch-end record.
   */
  lastDrainedEpics?: readonly DrainedEpic[];
}

export interface IterationRun {
  run: GoalRun;
  before: State;
  recordsBefore: StepRecord[];
  resume: boolean;
  /**
   * The half of the interrupted iteration this pass resumes: `front` when it
   * died before its decision, so the ingestion sequence and the boundary still
   * run; `work` when the architect already decided and only work was left.
   */
  resumePhase: "front" | "work";
  resumeHolds: Hold[];
  iteration: number;
  /**
   * The drains the last dispatch left, for this iteration's boundary pack. A
   * front-phase resume re-enters an iteration that never dispatched, so it
   * reads the previous iteration's roster.
   */
  previousDrainedEpics: readonly DrainedEpic[];
  digestSteer: Steer | null;
  resumeSteerPm?: SteerPmRun;
  front: FrontResult;
  boundary?: BoundaryResult;
  decision: GoalDecision;
  seenSteers: string[];
  dispatched?: DispatchResult;
  dispatchCause?: Cause;
  processedBefore: number;
  humanInterventions: number;
  frontFinished: boolean;
  lastSummary?: string;
  ended?: LaunchEnded;
  stopCause?: Cause;
}
