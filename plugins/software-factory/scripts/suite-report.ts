/**
 * One normalized file-set check for a test run's JUnit report: the report's
 * case files must equal the selected files after declared skips in one
 * package-relative namespace, with at least one case per selected file.
 * Callers that require execution (`requireExecuted`, the named suites) also
 * require at least one executed case in the run; a selected file whose
 * reported cases are all skipped still passes and is returned in `skippedOnly`,
 * while a selected file that reports no case still fails the file-set check.
 * Declared skip/quarantine exclusions are already removed from the selected
 * set by callers and never count as execution.
 * Windows separators, `./`, repo-relative prefixes, absolute paths and
 * cache-epoch worktree prefixes all normalize to the same file.
 */
import fs from "node:fs";
import path from "node:path";
import {
  type ParsedCase,
  type ParsedJunit,
  parseJunit,
} from "../src/core/checks/junit.js";
import { removeFileSync } from "../src/core/fs-retry.js";
import { omitSkipped } from "../src/core/test-suites.js";
import { errorMessage } from "../src/core/text.js";

function toSlashes(file: string): string {
  return file.trim().replaceAll("\\", "/");
}

function normalizeDrive(file: string): string {
  return /^[a-z]:\//i.test(file)
    ? `${file.charAt(0).toUpperCase()}${file.slice(1)}`
    : file;
}

function pathSegments(file: string): string[] {
  return file.split("/").filter((part) => part !== "" && part !== ".");
}

function sameSegment(a: string, b: string): boolean {
  if (a === b) return true;
  return (
    /^[a-zA-Z]:$/.test(a) &&
    /^[a-zA-Z]:$/.test(b) &&
    a.toLowerCase() === b.toLowerCase()
  );
}

function isAbsoluteFile(file: string): boolean {
  return file.startsWith("/") || /^[A-Za-z]:\//.test(file);
}

function stripAbsolutePrefix(
  file: string,
  baseSegments: readonly string[],
): string | undefined {
  const fileSegments = pathSegments(file);
  for (let len = baseSegments.length; len >= 1; len--) {
    const suffix = baseSegments.slice(-len);
    for (let start = 0; start + len <= fileSegments.length; start++) {
      const matches = suffix.every((segment, offset) =>
        sameSegment(segment, fileSegments[start + offset] ?? ""),
      );
      if (matches) return fileSegments.slice(start + len).join("/");
    }
  }
  return undefined;
}

function stripRelativePrefix(
  file: string,
  baseSegments: readonly string[],
): string {
  const fileSegments = pathSegments(file);
  for (let len = baseSegments.length; len >= 2; len--) {
    const suffix = baseSegments.slice(-len);
    if (
      fileSegments.length > len &&
      suffix.every((segment, offset) =>
        sameSegment(segment, fileSegments[offset] ?? ""),
      )
    ) {
      return fileSegments.slice(len).join("/");
    }
  }
  return fileSegments.join("/");
}

/** Canonical package-relative name for one report or selection path. */
export function normalizeReportFile(file: string, base: string): string {
  const cleaned = normalizeDrive(path.posix.normalize(toSlashes(file)));
  if (cleaned === "" || cleaned === ".") return "";
  const baseSegments = pathSegments(
    normalizeDrive(path.posix.normalize(toSlashes(base))),
  );
  if (isAbsoluteFile(cleaned)) {
    const rest = stripAbsolutePrefix(cleaned, baseSegments);
    return rest === undefined ? cleaned.replace(/\/+$/, "") : rest;
  }
  return stripRelativePrefix(cleaned, baseSegments);
}

/** Suite files the report must name: the manifest minus the skipped ones. */
export function selectedSuiteFiles(
  suiteFiles: readonly string[],
  skipped: readonly string[],
  pkg: string,
): string[] {
  const kept = omitSkipped(
    suiteFiles.map((file) => `./${file}`),
    skipped,
    pkg,
  );
  return [...new Set(kept.map((file) => normalizeReportFile(file, pkg)))];
}

/** Distinct normalized files one parsed JUnit report names via its cases. */
export function reportedCaseFiles(
  report: ParsedJunit,
  base: string,
): Set<string> {
  const files = new Set<string>();
  for (const test of report.cases) {
    if (!test.file) continue;
    const file = normalizeReportFile(test.file, base);
    if (file !== "") files.add(file);
  }
  return files;
}

/** Normalized identity of one case to reconcile against a retry report. */
export type RetryCase = {
  key: string;
  label: string;
  file: string;
  name: string;
};

/** Normalized identity of one case, or undefined when it names no file. */
export function normalizedCase(
  test: ParsedCase,
  base: string,
): RetryCase | undefined {
  if (!test.file) return undefined;
  const file = normalizeReportFile(test.file, base);
  if (file === "") return undefined;
  const name = test.name ?? "";
  return { key: `${file}\0${name}`, label: `${file} > ${name}`, file, name };
}

/**
 * Normalized unique failed cases (`file > name`, normalized, deduped, in
 * report order) with `timedOut` set.
 */
export function timedOutCases(
  report: ParsedJunit | undefined,
  base: string,
): RetryCase[] {
  const cases: RetryCase[] = [];
  const seen = new Set<string>();
  for (const test of report?.cases ?? []) {
    if (test.status !== "fail" || !test.timedOut) continue;
    const normalized = normalizedCase(test, base);
    if (normalized === undefined || seen.has(normalized.key)) continue;
    seen.add(normalized.key);
    cases.push(normalized);
  }
  return cases;
}

/**
 * Labels of expected cases (`file > name`, normalized, deduped in order) that
 * no non-skip retry case accounts for. A retry case that fails again still
 * accounts for the case; a skipped retry case does not.
 */
export function unresolvedRetryCases(
  expected: readonly RetryCase[],
  retry: ParsedJunit | undefined,
  base: string,
): string[] {
  const retryKeys = new Set<string>();
  for (const test of retry?.cases ?? []) {
    if (test.status === "skip") continue;
    const normalized = normalizedCase(test, base);
    if (normalized !== undefined) retryKeys.add(normalized.key);
  }
  const unresolved: string[] = [];
  const seen = new Set<string>();
  for (const test of expected) {
    if (seen.has(test.key) || retryKeys.has(test.key)) continue;
    seen.add(test.key);
    unresolved.push(test.label);
  }
  return unresolved;
}

/** Why a parsed report fails to account for `selected`, or undefined when it matches. */
export function reportFileSetProblem(
  report: ParsedJunit,
  selected: readonly string[],
  options: { base: string; label: string; reportRel: string },
): string | undefined {
  const reported = reportedCaseFiles(report, options.base);
  const expected: string[] = [];
  const expectedSet = new Set<string>();
  for (const file of selected) {
    const normalized = normalizeReportFile(file, options.base);
    if (normalized === "" || expectedSet.has(normalized)) continue;
    expectedSet.add(normalized);
    expected.push(normalized);
  }
  const missing = expected.filter((file) => !reported.has(file));
  const extra = [...reported].filter((file) => !expectedSet.has(file)).sort();
  if (missing.length === 0 && extra.length === 0) return undefined;
  const counts = `${reported.size} of ${expected.length} files`;
  if (missing.length > 0) {
    const details = [`missing: ${missing.join(", ")}`];
    if (extra.length > 0) details.push(`extra: ${extra.join(", ")}`);
    return `tests gate: short file set: ${counts} for ${options.label} in ${options.reportRel} (${details.join("; ")})`;
  }
  return `tests gate: extra file set: ${counts} for ${options.label} in ${options.reportRel} (extra: ${extra.join(", ")})`;
}

export type ReportRead =
  { ok: true; report: ParsedJunit } | { ok: false; message: string };

/** Reads and parses one invocation's report, naming missing or unreadable files. */
export function readSuiteReport(
  reportPath: string,
  label: string,
  reportRel: string,
): ReportRead {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(reportPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        message: `tests gate: unreadable report: ${reportRel} for ${label}: ${errorMessage(error)}`,
      };
    }
  }
  if (stat === undefined) {
    return {
      ok: false,
      message: `tests gate: missing report: no JUnit report for ${label} in ${reportRel}`,
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      message: `tests gate: unreadable report: ${reportRel} for ${label}: not a file`,
    };
  }
  let xml: string;
  try {
    xml = fs.readFileSync(reportPath, "utf8");
  } catch (error) {
    return {
      ok: false,
      message: `tests gate: unreadable report: ${reportRel} for ${label}: ${errorMessage(error)}`,
    };
  }
  try {
    return { ok: true, report: parseJunit(xml) };
  } catch (error) {
    return {
      ok: false,
      message: `tests gate: unreadable report: ${reportRel} for ${label}: ${errorMessage(error)}`,
    };
  }
}

export type CheckedReport =
  | { ok: true; report: ParsedJunit; skippedOnly?: string[] }
  | { ok: false; message: string; report?: ParsedJunit };

/**
 * Normalized, deduped files in `report` (limited to `selected` when given)
 * that reported at least one case and no non-skip case, sorted.
 */
export function skippedOnlyFiles(
  report: ParsedJunit,
  selected: readonly string[] | undefined,
  base: string,
): string[] {
  const reportedFiles: string[] = [];
  const seen = new Set<string>();
  const executed = new Set<string>();
  for (const test of report.cases) {
    if (!test.file) continue;
    const file = normalizeReportFile(test.file, base);
    if (file === "") continue;
    if (!seen.has(file)) {
      seen.add(file);
      reportedFiles.push(file);
    }
    if (test.status !== "skip") executed.add(file);
  }
  const candidates =
    selected === undefined
      ? reportedFiles
      : [
          ...new Set(selected.map((file) => normalizeReportFile(file, base))),
        ].filter((file) => file !== "" && seen.has(file));
  return candidates.filter((file) => !executed.has(file)).sort();
}

/** One-line gate notice naming files whose reported cases were all skipped. */
export function formatSkippedOnlyFiles(
  label: string,
  files: readonly string[],
): string {
  return `tests gate: skipped-only file(s) for ${label}: ${files.join(", ")}`;
}

/** Reads one report and checks it against `selected` when a selection is known. */
export function checkSuiteReport(options: {
  reportPath: string;
  selected?: readonly string[];
  base: string;
  label: string;
  reportRel: string;
  requireExecuted?: boolean;
}): CheckedReport {
  const read = readSuiteReport(
    options.reportPath,
    options.label,
    options.reportRel,
  );
  if (!read.ok) return read;
  if (options.selected !== undefined) {
    const problem = reportFileSetProblem(
      read.report,
      options.selected,
      options,
    );
    if (problem !== undefined) {
      return { ok: false, message: problem, report: read.report };
    }
  }
  if (
    options.requireExecuted &&
    !read.report.cases.some((test) => test.status !== "skip")
  ) {
    return {
      ok: false,
      message: `tests gate: no executed cases for ${options.label} in ${options.reportRel}: report has no executed case (every case is skipped, or none was reported)`,
      report: read.report,
    };
  }
  const skippedOnly = skippedOnlyFiles(
    read.report,
    options.selected,
    options.base,
  );
  return skippedOnly.length > 0
    ? { ok: true, report: read.report, skippedOnly }
    : { ok: true, report: read.report };
}

export type SuiteReportVerdict =
  | { status: "ok"; files: number; skippedOnly?: string[] }
  | { status: "skipped" }
  | { status: "failed"; message: string };

/**
 * The report check's verdict. An explicit all-skipped selection is its own
 * status, never indistinguishable from an executed run with no report.
 */
export function verifySuiteReport(options: {
  reportPath: string;
  selected?: readonly string[];
  base: string;
  label: string;
  reportRel: string;
  allSkipped?: boolean;
  requireExecuted?: boolean;
}): SuiteReportVerdict {
  if (options.allSkipped) return { status: "skipped" };
  const checked = checkSuiteReport(options);
  if (!checked.ok) return { status: "failed", message: checked.message };
  return {
    status: "ok",
    files: reportedCaseFiles(checked.report, options.base).size,
    ...(checked.skippedOnly ? { skippedOnly: checked.skippedOnly } : {}),
  };
}

/**
 * The cached wrapper's report boundary: drop any stale declared report, verify
 * this invocation's report, and only then deliver it to the declared path.
 */
export function deliverSuiteReport(options: {
  reportPath: string;
  declaredPath?: string;
  selected?: readonly string[];
  base: string;
  label: string;
  reportRel: string;
  allSkipped?: boolean;
  requireExecuted?: boolean;
}): SuiteReportVerdict {
  const samePath =
    options.declaredPath !== undefined &&
    path.resolve(options.declaredPath) === path.resolve(options.reportPath);
  if (options.declaredPath && !samePath) {
    removeFileSync(options.declaredPath);
  }
  const verdict = verifySuiteReport(options);
  if (verdict.status !== "ok" || options.declaredPath === undefined) {
    return verdict;
  }
  if (samePath) return verdict;
  fs.mkdirSync(path.dirname(path.resolve(options.declaredPath)), {
    recursive: true,
  });
  fs.copyFileSync(options.reportPath, options.declaredPath);
  return verdict;
}
