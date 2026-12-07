/** Crash-class stop predicates shared by recovery, archive accounting and derive. */

import type { StepRecord } from "./types.js";

/**
 * Whether a stop is crash-class (a harness crash or an external kill) rather
 * than a clean exit, truncation, provider outage or timeout.
 */
export function isCrashStop(stop: StepRecord["stop"]): boolean {
  return (
    stop?.kind === "infra" &&
    (stop.cause === "crash" || stop.cause === "killed")
  );
}

/** Whether a stop is a timeout or a crash-class infra failure. */
export function isTimeoutOrCrashStop(stop: StepRecord["stop"]): boolean {
  return (
    isCrashStop(stop) || (stop?.kind === "infra" && stop.cause === "timeout")
  );
}

/**
 * A record recovery sealed after a hard death (SIGKILL, reboot, second signal):
 * a bare `infra: crash` with nothing the turn itself reported. A harness turn
 * that reported a crash carries its usage and prompt bytes; a throwing action
 * recorded by dispatch carries a cause and details. Only the bare seal counts
 * as an interruption; a reported crash counts against the task and blocks resume.
 */
export function isRecoveryCrash(rec: StepRecord): boolean {
  if (rec.stop?.kind !== "infra" || rec.stop?.cause !== "crash") return false;
  if (rec.ok !== false) return false;
  if (rec.cause !== undefined) return false;
  if (rec.stop.details !== undefined) return false;
  if (rec.usage !== undefined) return false;
  if (rec.promptBytes !== undefined) return false;
  return true;
}
