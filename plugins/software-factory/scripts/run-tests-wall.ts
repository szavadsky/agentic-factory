/**
 * The wall of one tests gate run: the sweep gets all of it, and the one retry
 * of red files gets a fixed bound inside what the sweep left. A run that uses
 * up its gate's wall is the gate's timeout, which the kernel reruns alone.
 */
import { GATE_DEADLINE_ENV } from "../src/kernel/gates-deadline.js";
import { positiveSecEnv } from "./run-tests-env.js";
import { remainingSuiteTimeoutSec } from "./run-tests-slot-admission.js";

/**
 * Wall (seconds) of a `--suite` run when unset externally. A hang backstop,
 * above the slowest loaded suite wall (agent-flow ran 1015 s at load 30),
 * matching the slow suites' gate walls.
 */
export const DEFAULT_SUITE_TIMEOUT_SEC = 1800;

/**
 * Bound (seconds) on the retry of red files: two minutes, covering observed
 * focused retries under concurrent gate load.
 */
export const RETRY_BOUND_SEC = 120;

/** How far either side of the gate deadline the gate's kill is waited for. */
const GATE_KILL_WAIT_MS = 5_000;

/**
 * This run's wall in seconds from now: `FACTORY_SUITE_TIMEOUT_SEC`, else the
 * `--suite` default, else unbounded (`Infinity`), and never past the gate
 * deadline, so time spent waiting for a slot counts against the gate wall.
 */
export function runWallSec(suiteName: string | undefined): number {
  return remainingSuiteTimeoutSec(
    positiveSecEnv(
      "FACTORY_SUITE_TIMEOUT_SEC",
      suiteName !== undefined
        ? DEFAULT_SUITE_TIMEOUT_SEC
        : Number.POSITIVE_INFINITY,
    ),
  );
}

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
