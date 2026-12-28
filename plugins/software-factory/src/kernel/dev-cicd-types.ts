/**
 * Kernel types and constants for structured dev-raised CI/CD concerns and the
 * `dev-pipeline` script dispatched in the raising turn's worktree.
 */

import type { GateFailureIdentity } from "./gate-identity-ledger-types.js";
import type { DevPipelineOutcome, GateConfig, StepRecord } from "./types.js";

export const DEV_PIPELINE_STEP = "dev-pipeline";

/** Key in `DispatchState.running` while the kernel's dev pipeline executes. */
export const DEV_PIPELINE_RUNNING_KEY = "__dev_pipeline__";

export interface DevPipelineRunResult {
  record: StepRecord;
  ok: boolean;
  outcome?: DevPipelineOutcome;
  error?: string;
}

/**
 * A dev-pipeline failure. `couldNotStart` marks the deterministic unrunnable class
 * (no tests gate, slow-tier-only gate, gate infra, missing pipeline command, timeout): the
 * run records an advisory `cannot close` verdict instead of failing, so
 * the launch never deadlocks on it.
 */
export interface DevPipelineError {
  error: string;
  couldNotStart?: true;
}

/** Outcome a kernel concern re-run records: closing, or the `cannot close` emergency-repair route. */
export interface ConcernRecovery {
  outcome: DevPipelineOutcome;
  summary: string;
  /** Worktree-relative test files the unblock turn disables; the kernel opens their repair. */
  skipTests?: string[];
  /** New or regressed identities confirmed for routing. */
  routedIdentities?: GateFailureIdentity[];
  /** Previously open identities that passed cleanly during recovery. */
  resolvedIdentities?: GateFailureIdentity[];
  /**
   * Kernel-observed red->green re-runs for flaky quarantine: a subset of the
   * resolved identities. Never set for too-slow greens (no red asserted) or
   * agent-asserted outcomes (code may have changed).
   */
  flippedIdentities?: GateFailureIdentity[];
}

export interface DevPipelineBodyResult {
  outcome: DevPipelineOutcome;
  summary: string;
  skipTests?: string[];
  routedIdentities: GateFailureIdentity[];
  resolvedIdentities: GateFailureIdentity[];
  /** Kernel-observed red->green flips; the only flaky-quarantine candidates. */
  flippedIdentities: GateFailureIdentity[];
}

/** The repo gate list and tests-gate fallback resolved for incident matching. */
export interface DevCicdGateCatalog {
  gates: readonly GateConfig[];
  fallbackGate?: GateConfig;
}

/** The store/config surface that resolves a repo's gates and goal directory. */
export interface DevCicdGateSource {
  store: { goalDir: string };
  configs: { repo: { gates: readonly GateConfig[] } };
}

/**
 * Deadline for a focused confirmation. This is one wall for the whole focused
 * confirmation: every attempt/target shares it, and the dispatch is held at
 * most one declared tests-gate timeout, and policy slack stays inside the
 * remaining wall. It never grants a fresh timeout per attempt.
 */
export interface ConfirmationDeadline {
  startedAtMs: number;
  timeoutSec: number;
  boundMs: number;
  expiresAtMs: number;
  /** Recorded wait milliseconds excluded from the deadline across attempts. */
  waitedMs?: number;
}

/** Either a resolved gate catalog or the repo config surface that resolves one. */
export type DevCicdGateInput = DevCicdGateCatalog | DevCicdGateSource;
