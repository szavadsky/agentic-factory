import fs from "node:fs";
import path from "node:path";
import {
  ctrfFindings,
  ctrfTestFileCount,
  ctrfTestRuntimes,
  parseCtrfReport,
} from "../core/checks/ctrf.js";
import { capFindings, type Finding } from "../core/checks/findings.js";
import type { ParsedCase, ParsedJunit } from "../core/checks/junit.js";
import { junitToCtrf } from "../core/checks/junit-findings.js";
import { logFindings, regexFindings } from "../core/checks/log-findings.js";
import { parseSarifLog, sarifFindings } from "../core/checks/sarif.js";
import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import { removeFileSync } from "../core/fs-retry.js";
import { parseTimingConcerns } from "../core/test-durations.js";
import type { FlowSlowdownConcern } from "../core/test-durations-types.js";
import { errorMessage } from "../core/text.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  normaliseRoots,
} from "./gate-evidence.js";
import type {
  CappedGateOutput,
  FindingSource,
  GateArtifacts,
  GateCheckMeta,
  GateInfra,
  GateReports,
  NormalisedGateReports,
} from "./gates-types.js";
import { parseGateRunConditions } from "./run-conditions.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import type { GateConfig } from "./types.js";

/** Characters of gate output a fix turn gets to read. */
export const GATE_OUTPUT_CAP = 4000;

/** Characters of each captured stream: head and tail, memory bounded. */
export const GATE_CAPTURE_CAP = GATE_OUTPUT_CAP * 4;

/**
 * The start failure's own line names the target and remedy; an empty stderr
 * keeps the shell's cannot-execute code.
 */
export function gateStartCause(stderr: string, code: number): string {
  return stderr.trim().split(/\r?\n/, 1)[0] || `exit ${code}`;
}

/**
 * 126/127 means the command never started: that start failure is infra in
 * gateDetails, and shell lines are not file findings.
 */
function isStartFailure(exitCode: number | null): boolean {
  return exitCode === 126 || exitCode === 127;
}

export const ANSI = new RegExp("\\u001b\\[[0-9;]*m", "g");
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

/**
 * Splits one gate run into the tail a fix turn reads and the complete captured
 * evidence behind it. The display is cut on a line boundary so a half line
 * cannot become a failure identity; the evidence keeps every captured line,
 * bounded by `GATE_CAPTURE_CAP`, so findings and identities are read before
 * that cut. When the run roots are known they are normalised before both: a
 * longer root would otherwise push the cut later and drop head names a shorter
 * root keeps, reading an unchanged red as new.
 */
export function capGateOutput(
  text: string,
  roots: readonly string[] = [],
): CappedGateOutput {
  const normalised = normaliseGateLog(text, roots).trim();
  if (normalised.length <= GATE_OUTPUT_CAP)
    return { output: normalised, truncated: false, evidence: normalised };
  const boundary = normalised.indexOf(
    "\n",
    normalised.length - GATE_OUTPUT_CAP,
  );
  // A single line longer than the display cap keeps no whole display line;
  // the complete line remains in the evidence.
  return boundary === -1
    ? { output: "", truncated: true, evidence: normalised }
    : {
        output: normalised.slice(boundary + 1),
        truncated: true,
        evidence: normalised,
      };
}

/**
 * Strips ANSI escapes, then root-normalises every line of a captured gate log
 * before any display cut. ANSI must go first: a colour escape before an
 * absolute path defeats `normaliseRoots`' lookbehind.
 */
function normaliseGateLog(text: string, roots: readonly string[]): string {
  return text
    .split("\n")
    .map((line) => {
      const clean = line.replace(ANSI, "");
      return roots.length === 0 ? clean : normaliseRoots(clean, roots);
    })
    .join("\n");
}

/**
 * The normalized diagnostic lines of a complete captured log: ANSI stripped,
 * trimmed, empty lines dropped and duplicates collapsed, so a record keeps one
 * bounded identity line per distinct failure.
 */
export function gateEvidenceLines(text: string): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(ANSI, "").trim();
    if (line === "" || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

export {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  normaliseRoots,
} from "./gate-evidence.js";

export function failingChecks(checks: readonly CheckResult[]): CheckResult[] {
  return checks.filter((c) => !c.ok);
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

function nonEmptyRuntimes(
  runtimes: Record<string, number>,
): Record<string, number> | undefined {
  return Object.keys(runtimes).length > 0 ? runtimes : undefined;
}

async function selectReportFindings(
  gate: GateConfig,
  artifacts: GateArtifacts,
  cwd?: string,
): Promise<{
  findings?: Finding[];
  testRuntimes?: Record<string, number>;
  reportFileCount?: number;
}> {
  let testRuntimes: Record<string, number> | undefined;
  let reportFileCount: number | undefined;
  if (artifacts.ctrf) {
    const report = parseCtrfReport(artifacts.ctrf);
    const runtimes = nonEmptyRuntimes(ctrfTestRuntimes(report, cwd));
    if (runtimes) {
      testRuntimes = runtimes;
      reportFileCount = ctrfTestFileCount(report, cwd);
    }
    const findings = ctrfFindings(gate.id, report, cwd);
    if (findings.length > 0) return { findings, testRuntimes, reportFileCount };
  }
  if (artifacts.junit) {
    const report = await junitToCtrf(gate.id, artifacts.junit, cwd);
    if (!testRuntimes) {
      const runtimes = nonEmptyRuntimes(ctrfTestRuntimes(report, cwd));
      if (runtimes) {
        testRuntimes = runtimes;
        reportFileCount = ctrfTestFileCount(report, cwd);
      }
    }
    const findings = ctrfFindings(gate.id, report, cwd);
    if (findings.length > 0) return { findings, testRuntimes, reportFileCount };
  }
  if (artifacts.sarif) {
    const findings = sarifFindings(
      gate.id,
      parseSarifLog(artifacts.sarif),
      cwd,
    );
    if (findings.length > 0) return { findings, testRuntimes, reportFileCount };
  }
  return { testRuntimes, reportFileCount };
}

/**
 * Normalises a gate's reports into the shared finding model and extracts
 * passing per-test runtimes when CTRF (or JUnit converted to CTRF) is present.
 */
export async function normaliseGateReports(
  gate: GateConfig,
  artifacts: GateArtifacts,
  cwd?: string,
): Promise<NormalisedGateReports> {
  const reported = artifacts.conditions
    ? parseGateRunConditions(artifacts.conditions)
    : undefined;
  if (isStartFailure(artifacts.exitCode))
    return { findings: [], findingSource: "log" };
  const selected = await selectReportFindings(gate, artifacts, cwd);
  const withRuntimes = (
    findings: Finding[],
    findingSource: FindingSource,
  ): NormalisedGateReports => {
    const capped = capFindings(findings);
    return {
      findings: capped.findings,
      findingSource,
      ...(capped.overflow ? { findingOverflow: capped.overflow } : {}),
      ...(selected.testRuntimes
        ? {
            testRuntimes: selected.testRuntimes,
            testRunConditions: {
              cache: reported?.cache ?? "unknown",
              workers: reported?.workers ?? null,
              suite: reported?.suite ?? null,
              fileCount: selected.reportFileCount ?? 0,
            } satisfies TestRunConditions,
          }
        : {}),
    };
  };
  if (selected.findings) return withRuntimes(selected.findings, "report");
  const fromRegex = regexFindings(
    gate.id,
    artifacts.log,
    gate.format?.regex ?? [],
  );
  if (fromRegex.length > 0) return withRuntimes(fromRegex, "regex");
  return withRuntimes(
    logFindings(
      gate.id,
      artifacts.log,
      artifacts.exitCode,
      gate.format?.noise ?? [],
    ),
    "log",
  );
}

/**
 * One model for a gate's findings. A native CTRF report wins, a JUnit report
 * is converted to CTRF, and a SARIF log is validated against the OASIS 2.1.0
 * schema. With no report, the repo-declared log regexes are the escape hatch;
 * when they match nothing the red log itself names the findings by exit code.
 * A start failure (126/127) names no findings; it is infra recorded in
 * gateDetails. A declared report that cannot be read throws; the caller
 * records the fault as a note and decides the verdict by exit code, so a
 * report-shape surprise never overrides the command's own result.
 */
export async function normaliseFindings(
  gate: GateConfig,
  artifacts: GateArtifacts,
): Promise<Finding[]> {
  return (await normaliseGateReports(gate, artifacts)).findings;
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

/** The worktree-relative report paths a gate declares, resolved against its cwd. */
export function gateReportPaths(gate: GateConfig, cwd: string) {
  const junit = gate.format?.junit
    ? path.resolve(cwd, gate.format.junit)
    : undefined;
  return {
    junit,
    ctrf: gate.format?.ctrf ? path.resolve(cwd, gate.format.ctrf) : undefined,
    sarif: gate.format?.sarif
      ? path.resolve(cwd, gate.format.sarif)
      : undefined,
    conditions: junit ? `${junit}.conditions.json` : undefined,
  };
}

/**
 * Where a test runner leaves its flake record: beside the declared JUnit
 * report. A gate declaring no JUnit report has no record.
 */
export function gateFlakePath(
  gate: GateConfig,
  cwd: string,
): string | undefined {
  const { junit } = gateReportPaths(gate, cwd);
  return junit ? `${junit}.flakes.json` : undefined;
}

/**
 * Reads and consumes the flake record as `file > test` names. Absent means no
 * flake; an unreadable record throws rather than reading as none.
 */
export function readGateFlakes(file: string): string[] {
  try {
    if (!fs.existsSync(file)) return [];
    const records = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{
      file: string;
      test: string;
    }>;
    return records.map((record) => `${record.file} > ${record.test}`);
  } catch (error) {
    throw new Error(`flake record unreadable: ${errorMessage(error)}`);
  } finally {
    removeFileSync(file);
  }
}

/**
 * Where a test runner leaves its advisory e2e timing concerns: beside the
 * declared JUnit report. A gate declaring no JUnit report has no record.
 */
export function gateTimingConcernsPath(
  gate: GateConfig,
  cwd: string,
): string | undefined {
  const { junit } = gateReportPaths(gate, cwd);
  return junit ? `${junit}.timing-concerns.json` : undefined;
}

/**
 * Reads and consumes advisory e2e timing concerns. Absent means none; an
 * unreadable record throws so callers record a note without failing the gate.
 */
export function readGateTimingConcerns(file: string): FlowSlowdownConcern[] {
  try {
    if (!fs.existsSync(file)) return [];
    return parseTimingConcerns(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `timing concerns record unreadable: ${errorMessage(error)}`,
    );
  } finally {
    removeFileSync(file);
  }
}

function readGateReport(
  file: string,
  label: string,
): { text?: string; note?: string } {
  try {
    if (!fs.existsSync(file)) return { note: `${label} report not generated` };
    const text = fs.readFileSync(file, "utf8");
    if (text.trim() === "") return { note: `${label} report is empty` };
    return { text };
  } catch (error) {
    return {
      note: `${label} report unreadable: ${errorMessage(error)}`,
    };
  } finally {
    removeFileSync(file);
  }
}

/** Reads and consumes every report the gate declared, or names the first report anomaly as a note. */
export function readGateReports(cwd: string, gate: GateConfig): GateReports {
  const paths = gateReportPaths(gate, cwd);
  const contents: GateReports["contents"] = {};
  let note: string | undefined;
  for (const [kind, label] of [
    ["junit", "JUnit"],
    ["ctrf", "CTRF"],
    ["sarif", "SARIF"],
  ] as const) {
    const file = paths[kind];
    if (!file) continue;
    const report = readGateReport(file, label);
    if (report.note) note ??= report.note;
    else if (report.text !== undefined) contents[kind] = report.text;
  }
  if (paths.conditions && fs.existsSync(paths.conditions)) {
    const report = readGateReport(paths.conditions, "run conditions");
    if (report.note) note ??= report.note;
    else if (report.text !== undefined) contents.conditions = report.text;
  }
  return {
    contents,
    ...(note ? { note } : {}),
    reportDecides: Boolean(paths.junit || paths.ctrf || paths.sarif),
  };
}

/**
 * Mirrors the baseline infra check: a gate that never started waiting on
 * holders is infra evidence, never a red tree.
 */
export function gateWaitInfraCheck(
  gate: Pick<GateConfig, "id">,
  error: unknown,
): CheckResult {
  return {
    name: gate.id,
    ok: false,
    summary: errorMessage(error),
    output: capGateOutput("").output,
    fingerprint: fingerprintText(`${gate.id}:false:${errorMessage(error)}`, {
      lowercase: false,
    }),
    details: {
      kind: "infra",
      cause: errorMessage(error),
    } satisfies GateInfra,
  };
}
