import type { LockData } from "../cli/types.js";
import type { Outcome, StepRecord } from "./types.js";

/** Observed goal-lock status for evaluating unknown-host or legacy records. */
export interface GoalLockProbe {
  free: boolean;
  lockInfo?: LockData;
}

/** Injected host/lock probes for `assessRecordLiveness` (defaults to live host). */
export interface RecordLivenessContext {
  host?: string;
  bootId?: string;
  isProcessAlive?: (pid: number) => boolean;
  processStartTime?: (pid: number) => string | undefined;
  goalLock?: GoalLockProbe;
  selfPid?: number;
  selfLaunchId?: string;
  now?: () => number;
}

/** Verdict of the single record-owner liveness predicate. */
export interface RecordLivenessResult {
  live: boolean;
  reason: string;
}

/** Options for closing dead-owner orphan records in one pass. */
export interface CloseOrphansOptions {
  closedBy: "recovery" | "dispatch";
  liveness?: RecordLivenessContext;
  /** Recovery adopts valid completed ingestion outcomes instead of crashing them. */
  adoptOutcome?: (record: StepRecord) => Outcome | undefined;
}

/** Result of closing dead-owner orphan records. */
export interface CloseOrphansResult {
  closed: number;
  adopted: number;
}
