/** Pure gate-check predicates and record-detail readers shared by derive, adjudication, and gates. */

import type { Finding } from "../core/checks/findings.js";
import type { ParsedCase, ParsedJunit } from "../core/checks/junit.js";
import type { CheckResult } from "../core/checks/types.js";
import { normaliseRoots } from "./gate-evidence.js";
import type { GateCheckMeta } from "./gates-types.js";

/** A POSIX absolute path; its prefix is a run root, never part of the failure. */
const ABSOLUTE_PATH_TEST = /(?<![\w:/])\/(?:[^\s:'"()/]+\/)+[^\s:'"()/]+/;
/** A Windows absolute path; its drive or share prefix is not identity either. */
const WINDOWS_PATH_TEST =
  /(?<![\w:/])[A-Za-z]:[\\/](?:[^\s:'"()\\/]+[\\/])*[^\s:'"()\\/]+/;

export const ANSI = new RegExp("\\u001b\\[[0-9;]*m", "g");

/** A red gate that printed nothing: the only identity it offers is its name. */
export const UNIDENTIFIED_GATE_FAILURE = "<unidentified failure>";

/** What a gate producer knows about its own run but the signature reader cannot. */
export function gateCheckMeta(check: CheckResult): GateCheckMeta {
  const details = check.details;
  if (typeof details !== "object" || details === null) return { roots: [] };
  const meta = details as { roots?: unknown };
  return {
    roots: Array.isArray(meta.roots)
      ? meta.roots.filter((root): root is string => typeof root === "string")
      : [],
  };
}

/** A red the task is shown but never charged: an advisory gate or task. */
export function isAdvisoryCheck(check: CheckResult): boolean {
  return check.advisory === true;
}

/** Bun's unresolved dependency diagnostic: environment fault, not a task regression. */
const MISSING_PACKAGE_ERROR =
  /^error: Cannot find package (['"])[^'"]+\1 from /m;

/** Whether a check reports Bun being unable to resolve an installed package. */
export function isMissingDependencyCheck(check: {
  ok: boolean;
  output?: string;
  details?: unknown;
}): boolean {
  if (check.ok) return false;
  const hasError = (value: unknown): boolean =>
    typeof value === "string" &&
    MISSING_PACKAGE_ERROR.test(value.replace(ANSI, ""));
  if (hasError(check.output)) return true;
  const details = check.details;
  if (typeof details !== "object" || details === null) return false;
  const record = details as { evidenceLines?: unknown; findings?: unknown };
  if (
    Array.isArray(record.evidenceLines) &&
    record.evidenceLines.some(hasError)
  )
    return true;
  return (
    Array.isArray(record.findings) &&
    record.findings.some((finding) => {
      if (typeof finding !== "object" || finding === null) return false;
      return hasError((finding as { message?: unknown }).message);
    })
  );
}

export function isInfraCheck(check: CheckResult): boolean {
  const details = check.details;
  if (typeof details === "object" && details !== null) {
    const record = details as { kind?: unknown; verdict?: unknown };
    if (record.verdict === "red") return false;
    if (record.kind === "infra") return true;
  }
  if (isMissingDependencyCheck(check)) return true;
  // A missing gate runner reports `exit 127` with no details at all (00801),
  // and lease wait timeouts are kernel-owned too: a failing task cannot forge
  // the summary, so the shell's cannot-execute codes and lease wait timeouts
  // are infra evidence on their own.
  return (
    !check.ok && /(?:exit 12[67]|lease wait timed out)/.test(check.summary)
  );
}

export function gateCleanupCause(check: CheckResult): string | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const cleanup = (details as { cleanup?: unknown }).cleanup;
  if (typeof cleanup !== "object" || cleanup === null) return undefined;
  const cause = (cleanup as { cause?: unknown }).cause;
  return typeof cause === "string" ? cause : undefined;
}

export function isCleanupUnresolved(check: CheckResult): boolean {
  return gateCleanupCause(check) !== undefined;
}

/**
 * A red check recorded before run roots were stored whose output prints an
 * absolute path: without roots its path stays absolute while current runs keep
 * the tail below their known root, so it must never contribute inherited red.
 * `checkBase` re-runs a baseline containing one instead of reusing it. Outputs
 * without absolute paths (reason lines, relative diagnostics, silent) match
 * the same with or without roots and stay usable.
 */
export function isStaleGateCheck(check: CheckResult): boolean {
  if (check.ok || isInfraCheck(check)) return false;
  const details = check.details;
  if (
    typeof details === "object" &&
    details !== null &&
    Array.isArray((details as { roots?: unknown }).roots)
  )
    return false;
  return (
    ABSOLUTE_PATH_TEST.test(check.output) ||
    WINDOWS_PATH_TEST.test(check.output)
  );
}

function detailRecord(details: unknown): Record<string, unknown> | undefined {
  return typeof details === "object" && details !== null
    ? (details as Record<string, unknown>)
    : undefined;
}

/** Report, regex or legacy JUnit errors: identity independent of the console stream. */
function hasStructuredErrorIdentity(record: Record<string, unknown>): boolean {
  const findings = record.findings;
  if (Array.isArray(findings)) {
    return findings.some((finding) => {
      if (typeof finding !== "object" || finding === null) return false;
      const item = finding as { tool?: unknown; severity?: unknown };
      return item.tool !== "log" && item.severity === "error";
    });
  }
  const junit = record.junit;
  if (typeof junit !== "object" || junit === null) return false;
  const parsed = junit as { cases?: unknown; suiteFailed?: unknown };
  return (
    parsed.suiteFailed === true ||
    (Array.isArray(parsed.cases) &&
      parsed.cases.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { status?: unknown }).status === "fail",
      ))
  );
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && value > 0 ? value : 0;
}

function droppedErrors(record: Record<string, unknown>): number {
  const overflow = record.findingOverflow;
  if (typeof overflow !== "object" || overflow === null) return 0;
  return positiveNumber(
    (overflow as { droppedErrors?: unknown }).droppedErrors,
  );
}

/**
 * A check whose recorded failure identity is incomplete: a lost stream, a
 * finding cap that dropped errors, or a legacy red whose recorded tail cannot
 * prove the complete log was kept. Such a check must never be inherited on a
 * matching tail; its comparison re-runs the gate for fresh evidence instead.
 */
export function isIncompleteGateEvidence(check: CheckResult): boolean {
  if (check.ok || isInfraCheck(check)) return false;
  const record = detailRecord(check.details);
  if (record === undefined) return true;
  if (record.identityIncomplete === true) return true;
  // Only a record written with the complete-evidence capture (which always
  // stamps findingSource) can vouch that its findings are normalised and its
  // stream lines are the whole log.
  if (typeof record.findingSource !== "string") return true;
  // A report or declared pattern names its failures independently of the
  // console stream; only dropped error identities make that incomplete.
  if (hasStructuredErrorIdentity(record)) return droppedErrors(record) > 0;
  if (positiveNumber(record.captureDroppedBytes) > 0) return true;
  // Captured diagnostic lines are the complete identity evidence behind the
  // display cut.
  if (Array.isArray(record.evidenceLines)) return false;
  return (
    record.outputTruncated === true ||
    /output truncated (?:for display|at capture)/.test(check.summary)
  );
}

/** The reds that block: cleanup-unresolved checks always, plus every other failure except an advisory one. */
export function blockingFailures(
  checks: readonly CheckResult[],
): CheckResult[] {
  return checks.filter(
    (c) => isCleanupUnresolved(c) || (!c.ok && !isAdvisoryCheck(c)),
  );
}

/**
 * The failing checks a record charges the task: every red it holds except the
 * ones stamped `inherited` when it closed. A record written before the stamp
 * carries none, so its reds keep the reading they had then.
 */
export function attributedFailures(
  checks: readonly CheckResult[] | undefined,
): CheckResult[] {
  return blockingFailures(checks ?? []).filter(
    (check) => check.attribution !== "inherited",
  );
}

/** Whether a record's checks carry the close-time attribution stamp. */
export function checksAttributed(
  checks: readonly CheckResult[] | undefined,
): boolean {
  return (checks ?? []).some((check) => check.attribution !== undefined);
}

/**
 * The normalized diagnostic lines a check carries: the complete captured lines
 * when the display cut kept them, else the stored display tail. `gateSignatures`
 * and the ledger read identities here, never from the display cut alone.
 */
export function gateDiagnosticLines(check: CheckResult): string[] {
  const roots = gateCheckMeta(check).roots;
  const details = check.details;
  if (typeof details === "object" && details !== null) {
    const stored = (details as { evidenceLines?: unknown }).evidenceLines;
    if (Array.isArray(stored)) {
      return stored
        .filter((line): line is string => typeof line === "string")
        .map((line) => normaliseRoots(line.replace(ANSI, "").trim(), roots))
        .filter((line) => line !== "");
    }
  }
  const lines: string[] = [];
  for (const raw of check.output.split("\n")) {
    const line = normaliseRoots(raw.replace(ANSI, "").trim(), roots);
    if (line !== "") lines.push(line);
  }
  return lines;
}

export function junitDetails(check: CheckResult): ParsedJunit | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const junit = (details as { junit?: unknown }).junit;
  if (typeof junit !== "object" || junit === null) return undefined;
  return Array.isArray((junit as { cases?: unknown }).cases)
    ? (junit as ParsedJunit)
    : undefined;
}

/** A case's identity within its gate: the report's file, then its name. */
export function caseLabel(c: ParsedCase): string {
  return c.file ? `${c.file} > ${c.name}` : c.name;
}

/** Findings a check record keeps, when it carries the new model. */
export function findingDetails(check: CheckResult): Finding[] | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const findings = (details as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return undefined;
  return findings.filter(isFinding);
}

function isFinding(value: unknown): value is Finding {
  if (typeof value !== "object" || value === null) return false;
  const finding = value as Partial<Finding>;
  return (
    typeof finding.check === "string" &&
    typeof finding.tool === "string" &&
    typeof finding.message === "string" &&
    typeof finding.fingerprint === "string" &&
    (finding.severity === "error" ||
      finding.severity === "warning" ||
      finding.severity === "info")
  );
}
