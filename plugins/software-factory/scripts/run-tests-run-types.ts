/**
 * Shapes shared by the tests gate runner and the module that runs one
 * `bun test` sweep under a seam.
 */

import type { Lease } from "../src/core/lease-store-types.js";

/** Everything one bun test run needs from the runner that owns it. */
export interface BunRunContext {
  /** The timings file the sweep updates; the retry does not. */
  timingsPath: string;
  /** Active run budget in milliseconds; recorded waits are excluded. */
  budgetMs: number;
  /** Shared wait-event log; recorded waits pause the run budget. */
  waitsPath?: string;
  /** Aborted when the runner is interrupted, killing the run's tree. */
  signal: AbortSignal;
  /** Measured host slowdown (>= 1) forwarded via FACTORY_HOST_SPEED_SLOWDOWN. */
  hostSpeedSlowdown?: number;
  /** Outer lease held by the runner, published to and bound against the child. */
  lease?: Lease;
}

/** The outcome of one bun test run. */
export interface BunRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

/** Everything the timed-out case retry run needs from the runner that owns it. */
export interface RetryRunOptions {
  file: string;
  testNamePattern: string;
  timingsPath: string;
  reportPath: string;
  /** Active budget remaining in the run wall when the retry starts. */
  remainingMs: number;
  /** Optional per-file expected attempt bound (ms) inside `remainingMs`. */
  expectedAttemptMs?: number;
  /** Shared wait-event log; recorded waits pause the retry budget. */
  waitsPath?: string;
  signal: AbortSignal;
  workers: number;
  hostSpeedSlowdown: number;
  lease?: Lease;
}

/** The outcome of one timed-out case retry and the budget it was given. */
export interface RetryRunResult {
  status: number | null;
  timedOut: boolean;
  retryBudgetSec: number;
}
