/**
 * Infra gate evidence the kernel itself owns: the gate's wall timeout and the
 * shell's cannot-execute codes, the stamp adjudication and derive read, and
 * the stop shape an infra incident produces.
 */
import type { CheckResult } from "../core/checks/types.js";
import type { InfraCause } from "../harness/types.js";
import type { ProcessResult } from "../core/proc.js";
import { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "../core/lease-store.js";

/** The summary lead of a gate the host killed. */
const KILLED_SUMMARY = "killed by the host";

/**
 * How the host failed a gate command, as opposed to the command's own verdict:
 * wall timeout, cannot-execute start failure, lease wait timeout, or host kill.
 */
export function hostFault(
  res: ProcessResult,
): "timeout" | "start" | "lease-wait" | "killed" | undefined {
  if (res.timedOut) return "timeout";
  if (res.aborted) return undefined;
  if (res.spawnFailed !== undefined || res.code === 126 || res.code === 127)
    return "start";
  if (res.code === LEASE_WAIT_TIMEOUT_EXIT_CODE) return "lease-wait";
  // A shell reports a child ended by SIGKILL (the OOM killer) or SIGTERM as 128 + signal.
  if (res.signal !== undefined || res.code === 137 || res.code === 143)
    return "killed";
  return undefined;
}

/** The summary and cause of a gate the host killed. */
export function killedSummary(res: ProcessResult): string {
  return `${KILLED_SUMMARY} (${res.signal ?? `exit ${res.code}`})`;
}

/** True when a failing check's command was killed by the host. */
export function isKilledGate(check: { ok: boolean; summary: string }): boolean {
  return !check.ok && check.summary.startsWith(KILLED_SUMMARY);
}

/** True when a failing check timed out under the kernel's wall clock. */
export function isTimeoutGate(check: {
  ok: boolean;
  summary: string;
}): boolean {
  return !check.ok && check.summary.toLowerCase().includes("timed out");
}

/**
 * Infra gate evidence the kernel itself owns: the gate's own wall timeout and
 * the shell's cannot-execute codes. Gate output is not evidence — a failing
 * task may print anything, so output is never consulted.
 */
function isInfraGate(check: {
  ok: boolean;
  summary: string;
  details?: unknown;
}): boolean {
  if (check.ok) return false;
  if (isTimeoutGate(check)) return true;
  if (check.summary.includes("lease wait timed out")) return true;
  if (/exit 12[67]/.test(check.summary)) return true;
  if (
    typeof check.details === "object" &&
    check.details !== null &&
    (check.details as { kind?: unknown }).kind === "infra"
  )
    return true;
  return false;
}

/** Stamps timed-out and unstartable gates as infra before adjudication or finish. */
export function markInfraGates(checks: CheckResult[]): void {
  for (const check of checks) {
    if (!check.ok && isInfraGate(check)) {
      check.details = {
        ...(typeof check.details === "object" && check.details
          ? check.details
          : {}),
        kind: "infra",
      };
    }
  }
}

/** Strips any infra stamp so a `red` verdict or a fallback enters normal gate adjudication. */
function clearInfraStamp(check: CheckResult): CheckResult {
  const details =
    typeof check.details === "object" && check.details !== null
      ? { ...(check.details as Record<string, unknown>) }
      : {};
  delete details.kind;
  details.verdict = "red";
  return { ...check, details };
}

export function clearInfraStamps(
  checks: readonly CheckResult[],
  targets: ReadonlySet<string>,
): CheckResult[] {
  return checks.map((check) =>
    targets.has(check.name) ? clearInfraStamp(check) : check,
  );
}

/** The stop cause for the infra gates an incident was opened on. */
export function infraStopCause(checks: readonly CheckResult[]): InfraCause {
  return checks.some(isTimeoutGate) ? "timeout" : "crash";
}

/** The one-line stop detail an infra verdict produces. */
export function infraStopDetails(
  checks: readonly CheckResult[],
  handling: string,
): string {
  const names = checks.map((c) => `${c.name} (${c.summary})`).join(", ");
  return `infra verdict (${handling}): ${names}`;
}
