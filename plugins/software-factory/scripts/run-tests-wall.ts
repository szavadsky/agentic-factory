/**
 * The wall of one tests gate run: the sweep gets all of it, and the one retry
 * of timed-out cases gets a fixed bound inside what the sweep left. The run's
 * wall comes from its computed run budget in run-tests-limit.ts; a run that
 * uses up its gate's wall is the gate's timeout, which the kernel reruns alone.
 */
import { GATE_DEADLINE_ENV } from "../src/kernel/gates-deadline.js";

/**
 * Bound (seconds) on the retry of timed-out cases: two minutes, covering
 * observed focused retries under concurrent gate load.
 */
export const RETRY_BOUND_SEC = 120;

/** How far either side of the gate deadline the gate's kill is waited for. */
const GATE_KILL_WAIT_MS = 5_000;

/**
 * The retry's deadline in `performance.now()` ms: `RETRY_BOUND_SEC` from its
 * start, never past the run's wall. An unbounded run's retry is unbounded.
 */
export function retryDeadlineAt(
  retryStarted: number,
  wallDeadlineAt: number,
): number {
  return Number.isFinite(wallDeadlineAt)
    ? Math.min(retryStarted + RETRY_BOUND_SEC * 1000, wallDeadlineAt)
    : wallDeadlineAt;
}

/**
 * Retry active budget in ms: fixed bound capped by the remaining run budget.
 */
export function retryBudgetMsFor(remainingMs: number): number {
  return Math.min(RETRY_BOUND_SEC * 1000, Math.max(0, remainingMs));
}

/**
 * Called by a run its wall cut, before it exits. The kernel arms its kill
 * timer just after the deadline it exports, so exiting at that deadline could
 * report a red where the gate timed out: stay for the kill. A no-op when no
 * gate deadline is near.
 */
export async function awaitGateKill(): Promise<void> {
  const holdMs =
    Number(process.env[GATE_DEADLINE_ENV]) + GATE_KILL_WAIT_MS - Date.now();
  if (holdMs > 0 && holdMs < 2 * GATE_KILL_WAIT_MS) await Bun.sleep(holdMs);
}
