/**
 * Kernel types and constants for structured dev-raised CI/CD concerns and the
 * `dev-pipeline` script dispatched in the raising turn's worktree.
 */

import type { DevPipelineOutcome, StepRecord } from "./types.js";

export const DEV_PIPELINE_STEP = "dev-pipeline";

/** Key in `DispatchState.running` while the kernel's dev pipeline executes. */
export const DEV_PIPELINE_RUNNING_KEY = "__dev_pipeline__";

export interface DevPipelineRunResult {
  record: StepRecord;
  ok: boolean;
  outcome?: DevPipelineOutcome;
  error?: string;
}

/** The outcome a kernel concern re-run records: closing, or the architect route. */
export interface ConcernRecovery {
  outcome: DevPipelineOutcome;
  summary: string;
  /** Worktree-relative test files the unblock turn disables; the kernel opens their repair. */
  skipTests?: string[];
}
