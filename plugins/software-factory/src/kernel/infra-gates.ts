/**
 * Infra gate evidence the kernel itself owns: the gate's wall timeout and the
 * shell's cannot-execute codes, the stamp adjudication and derive read, and
 * the stop shape an infra incident produces.
 */
import type { CheckResult } from "../core/checks/types.js";
import type { InfraCause } from "../harness/types.js";
import type { ProcessResult } from "../core/proc.js";
import { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "../core/lease-store.js";
import { RUN_TIMEOUT_EXIT_CODE } from "../core/run-budget.js";
import { handleDiskFullFault, isDiskFullText } from "./owner-only-faults.js";
import { isMissingDependencyCheck } from "./gate-predicates.js";
import type { OwnerOnlyFault } from "./owner-only-faults-types.js";
import type { KernelRuntime } from "./types.js";

/** The summary lead of a gate the host killed. */
const KILLED_SUMMARY = "killed by the host";

/**
 * How the host failed a gate command, as opposed to the command's own verdict:
 * wall timeout, cannot-execute start failure, lease wait timeout, or host kill.
 */
export function hostFault(
  res: ProcessResult,
): "timeout" | "start" | "lease-wait" | "killed" | undefined {
  if (res.timedOut || res.code === RUN_TIMEOUT_EXIT_CODE) return "timeout";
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

/** True when a check never got its capacity: a queue limit, not a hung command. */
export function isLeaseWaitGate(check: {
  ok: boolean;
  summary: string;
}): boolean {
  return !check.ok && check.summary.includes("lease wait timed out");
}

/** True when a failing check timed out under the kernel's wall clock. */
export function isTimeoutGate(check: {
  ok: boolean;
  summary: string;
}): boolean {
  return (
    !check.ok &&
    !isLeaseWaitGate(check) &&
    check.summary.toLowerCase().includes("timed out")
  );
}

/** True when a failing check carries unambiguous full-disk evidence. */
export function isDiskFullGate(check: {
  ok: boolean;
  summary: string;
  output?: string;
  details?: unknown;
}): boolean {
  if (check.ok) return false;
  if (isDiskFullText(check.summary)) return true;
  if (check.output && isDiskFullText(check.output)) return true;
  if (typeof check.details === "object" && check.details !== null) {
    const details = check.details as {
      reason?: unknown;
      cause?: unknown;
      evidenceLines?: unknown;
    };
    if (details.reason === "disk-full") return true;
    if (typeof details.cause === "string" && isDiskFullText(details.cause)) {
      return true;
    }
    if (
      Array.isArray(details.evidenceLines) &&
      details.evidenceLines.some(
        (line) => typeof line === "string" && isDiskFullText(line),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Infra gate evidence the kernel itself owns: the gate's own wall timeout,
 * the shell's cannot-execute codes, missing installed packages, and
 * unambiguous full-disk errors. Other gate output is not evidence — a failing
 * task may print anything.
 */
function isInfraGate(check: {
  ok: boolean;
  summary: string;
  output?: string;
  details?: unknown;
}): boolean {
  if (check.ok) return false;
  if (isTimeoutGate(check)) return true;
  if (isLeaseWaitGate(check)) return true;
  if (/exit 12[67]/.test(check.summary)) return true;
  if (isDiskFullGate(check)) return true;
  if (
    typeof check.details === "object" &&
    check.details !== null &&
    (check.details as { kind?: unknown }).kind === "infra"
  )
    return true;
  if (isMissingDependencyCheck(check)) return true;
  return false;
}

/** Stamps timed-out, unstartable, missing-dependency and full-disk gates as infra before adjudication or finish. */
export function markInfraGates(checks: CheckResult[]): void {
  for (const check of checks) {
    if (!check.ok && isInfraGate(check)) {
      const diskFull = isDiskFullGate(check);
      check.details = {
        ...(typeof check.details === "object" && check.details
          ? check.details
          : {}),
        kind: "infra",
        ...(diskFull ? { reason: "disk-full" } : {}),
      };
    }
  }
}

/**
 * Marks every failing check in a disk-full run as disk-full infra so no test
 * tainted by a full disk is ever judged as the task's fault.
 */
export function markAllFailuresDiskFull(checks: CheckResult[]): void {
  for (const check of checks) {
    if (check.ok) continue;
    check.details = {
      ...(typeof check.details === "object" && check.details
        ? check.details
        : {}),
      kind: "infra",
      reason: "disk-full",
    };
  }
}

/** Clears disk-full infra stamps on targeted checks, leaving other infra evidence intact. */
function clearDiskFullStamps(
  checks: readonly CheckResult[],
  targets: ReadonlySet<string>,
): CheckResult[] {
  return checks.map((check) => {
    if (!targets.has(check.name) || !isDiskFullGate(check)) return check;
    const details =
      typeof check.details === "object" && check.details !== null
        ? { ...(check.details as Record<string, unknown>) }
        : {};
    delete details.reason;
    const preserveInfra =
      isTimeoutGate(check) ||
      isLeaseWaitGate(check) ||
      /exit 12[67]/.test(check.summary) ||
      typeof details.cause === "string";
    if (!preserveInfra) {
      delete details.kind;
      details.verdict = "red";
    }
    return { ...check, details };
  });
}

/**
 * Recovers failing gates that reported a full disk: reclaims factory scratch
 * and retries only those gates up to twice (three checks total). If the host
 * reports an owner-only fault, marks every failure in the run as disk-full
 * infra and returns that fault without consulting the infra agent or charging
 * the task. With no fault, healthy headroom and nothing reclaimed, clears
 * disk-full stamps so normal adjudication can decide the verdict; when the
 * final cleanup recovered space, marks every failure in the run as disk-full
 * infra so disk-triggered reds stay infra.
 */
export async function recoverDiskFullChecks(
  runtime: KernelRuntime,
  gateCwd: string,
  checks: CheckResult[],
  rerun: (targets: ReadonlySet<string>) => Promise<CheckResult[]>,
): Promise<{ checks: CheckResult[]; ownerOnly?: OwnerOnlyFault }> {
  let current = checks;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const diskFull = current.filter(isDiskFullGate);
    if (diskFull.length === 0) return { checks: current };
    const targets = new Set(diskFull.map((check) => check.name));
    const recovery = handleDiskFullFault(runtime, { paths: [gateCwd] });
    if (recovery.fault) {
      markAllFailuresDiskFull(current);
      return { checks: current, ownerOnly: recovery.fault };
    }
    if (!recovery.recovered) {
      return { checks: clearDiskFullStamps(current, targets) };
    }
    if (attempt === 2) {
      markAllFailuresDiskFull(current);
      return { checks: current };
    }
    const fresh = await rerun(targets);
    markInfraGates(fresh);
    const byName = new Map(fresh.map((check) => [check.name, check]));
    current = current.map((check) => byName.get(check.name) ?? check);
  }
  return { checks: current };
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
  if (checks.some(isLeaseWaitGate)) return "lease-wait";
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
