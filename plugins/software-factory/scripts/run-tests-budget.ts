/**
 * Budget planning for the tests gate runner: keeps the single focused retry
 * from being starved by sweep consumption, while respecting any externally
 * imposed suite timeout or remaining gate deadline after slot wait, and
 * preserving the default `--suite` green-sweep wall.
 */
import { positiveSecEnv } from "./run-tests-env.js";
import { remainingSuiteTimeoutSec } from "./run-tests-slot-admission.js";

/**
 * Default sweep timeout (seconds) for `--suite` runs when unset externally.
 * A hang backstop, above the slowest loaded suite wall (agent-flow ran 1015 s
 * at load 30), matching the slow suites' gate walls.
 */
export const DEFAULT_SUITE_TIMEOUT_SEC = 1800;

/**
 * Default bounded headroom (seconds) reserved for the single focused retry of
 * red files: 2x bun's 60s per-test timeout, covering observed focused retries
 * under concurrent gate load without starving a 900s gate's sweep.
 */
export const DEFAULT_RETRY_HEADROOM_SEC = 120;

/**
 * Maximum fraction of an externally imposed suite timeout reserved for retry
 * when the timeout cannot spare `DEFAULT_RETRY_HEADROOM_SEC` in full.
 */
export const MAX_RETRY_SHARE = 0.25;

export interface SuiteBudgetInput {
  /** Effective suite timeout in seconds (`Infinity` for unbounded runs). */
  suiteTimeoutSec: number;
  /** True when `FACTORY_SUITE_TIMEOUT_SEC` imposed an outer hard wall. */
  externalTimeout: boolean;
}

export interface SuiteBudget {
  /** The configured suite timeout (shown in deadline messages). */
  suiteTimeoutSec: number;
  /** True when the budget came from `FACTORY_SUITE_TIMEOUT_SEC` or a gate deadline. */
  externalTimeout: boolean;
  /** Wall budget (seconds) given to the initial sweep. */
  sweepTimeoutSec: number;
  /** Reserved headroom (seconds) for the single focused retry. */
  retryHeadroomSec: number;
  /** Hard outer wall (seconds) across sweep + retry (`Infinity` when unbounded). */
  outerTimeoutSec: number;
}

export interface ResolvedRunBudget {
  budget: SuiteBudget;
  sweepDeadlineAt: number;
  outerDeadlineAt: number;
}

/** Format seconds for gate messages without floating-point noise. */
export function formatBudgetSec(sec: number): string {
  return String(Number(sec.toPrecision(4)));
}

/**
 * Compute sweep, retry, and outer budgets:
 * - Unbounded runs keep sweep, retry, and outer deadlines at `Infinity`.
 * - Default `--suite` runs give the sweep the full default wall and a red sweep's retry its own 120s headroom.
 * - Externally imposed timeouts reserve `min(DEFAULT_RETRY_HEADROOM_SEC,
 *   suiteTimeoutSec * MAX_RETRY_SHARE)` inside the timeout for retry so sweep
 *   consumption cannot starve retry while total wall stays within the bound.
 */
export function planSuiteBudget(input: SuiteBudgetInput): SuiteBudget {
  const { suiteTimeoutSec, externalTimeout } = input;
  if (!Number.isFinite(suiteTimeoutSec)) {
    return {
      suiteTimeoutSec,
      externalTimeout,
      sweepTimeoutSec: Number.POSITIVE_INFINITY,
      retryHeadroomSec: Number.POSITIVE_INFINITY,
      outerTimeoutSec: Number.POSITIVE_INFINITY,
    };
  }
  if (!externalTimeout) {
    return {
      suiteTimeoutSec,
      externalTimeout,
      sweepTimeoutSec: suiteTimeoutSec,
      retryHeadroomSec: DEFAULT_RETRY_HEADROOM_SEC,
      outerTimeoutSec: suiteTimeoutSec + DEFAULT_RETRY_HEADROOM_SEC,
    };
  }
  const retryHeadroomSec = Math.min(
    DEFAULT_RETRY_HEADROOM_SEC,
    suiteTimeoutSec * MAX_RETRY_SHARE,
  );
  return {
    suiteTimeoutSec,
    externalTimeout,
    sweepTimeoutSec: suiteTimeoutSec - retryHeadroomSec,
    retryHeadroomSec,
    outerTimeoutSec: suiteTimeoutSec,
  };
}

/**
 * Resolve this run's budget and `performance.now()` deadlines from env after
 * slot admission returns, clamping to any remaining
 * `FACTORY_GATE_DEADLINE_AT_MS` so queued wait time counts against the gate
 * wall while retry keeps reserved headroom inside that bound.
 */
export function resolveSuiteBudget(
  started: number,
  suiteName: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): ResolvedRunBudget {
  const externalSuiteTimeoutSec = positiveSecEnv(
    "FACTORY_SUITE_TIMEOUT_SEC",
    Number.NaN,
    env,
  );
  const rawExternal = Number.isFinite(externalSuiteTimeoutSec);
  const baseTimeoutSec = rawExternal
    ? externalSuiteTimeoutSec
    : suiteName !== undefined
      ? DEFAULT_SUITE_TIMEOUT_SEC
      : Number.POSITIVE_INFINITY;
  const remainingGateSec = remainingSuiteTimeoutSec(
    Number.POSITIVE_INFINITY,
    env,
    nowMs,
  );
  const clampedByGate = remainingGateSec < baseTimeoutSec;
  let budget = planSuiteBudget({
    suiteTimeoutSec: clampedByGate ? remainingGateSec : baseTimeoutSec,
    externalTimeout: rawExternal || clampedByGate,
  });
  // If a default --suite run's sweep plus added retry headroom would spill
  // past the exported gate deadline, reserve retry headroom inside it.
  if (!budget.externalTimeout && remainingGateSec < budget.outerTimeoutSec) {
    budget = planSuiteBudget({
      suiteTimeoutSec: remainingGateSec,
      externalTimeout: true,
    });
  }
  return {
    budget,
    sweepDeadlineAt: Number.isFinite(budget.sweepTimeoutSec)
      ? started + budget.sweepTimeoutSec * 1000
      : Number.POSITIVE_INFINITY,
    outerDeadlineAt: Number.isFinite(budget.outerTimeoutSec)
      ? started + budget.outerTimeoutSec * 1000
      : Number.POSITIVE_INFINITY,
  };
}

/**
 * Deadline in `performance.now()` ms for the focused retry: its own reserved
 * headroom from `retryStarted`, capped by `outerDeadlineAt` when set.
 */
export function computeRetryDeadlineAt(
  retryStarted: number,
  retryHeadroomSec: number,
  outerDeadlineAt: number,
): number {
  if (!Number.isFinite(retryHeadroomSec)) return outerDeadlineAt;
  return Math.min(retryStarted + retryHeadroomSec * 1000, outerDeadlineAt);
}

/** Optional sweep-timeout note explaining reserved retry headroom. */
export function sweepBudgetNote(budget: SuiteBudget): string | undefined {
  if (!budget.externalTimeout || !Number.isFinite(budget.sweepTimeoutSec)) {
    return undefined;
  }
  return `sweep budget ${formatBudgetSec(budget.sweepTimeoutSec)}s; ${formatBudgetSec(budget.retryHeadroomSec)}s reserved for retry`;
}

/** Report that the focused retry exhausted its own retry budget. */
export function reportRetryDeadline(
  retryBudgetSec: number,
  budget: SuiteBudget,
  retriedFiles: readonly string[],
): void {
  const outer = budget.externalTimeout
    ? `suite timeout ${formatBudgetSec(budget.suiteTimeoutSec)}s`
    : `sweep budget ${formatBudgetSec(budget.sweepTimeoutSec)}s`;
  console.error(
    `tests gate: retry deadline ${formatBudgetSec(retryBudgetSec)}s exceeded (${outer}; retrying: ${retriedFiles.join(", ")})`,
  );
}
