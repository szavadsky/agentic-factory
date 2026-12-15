import { type CTRFReport, validate } from "ctrf";
import {
  GateReportError,
  makeFinding,
  parseReport,
  type Finding,
} from "./findings.js";
import { normalizeFindingFile } from "./paths.js";

/** Stable display label for one CTRF test entry across worktrees. */
function ctrfTestLabel(
  test: CTRFReport["results"]["tests"][number],
  cwd?: string,
): string {
  const file = normalizeFindingFile(test.filePath, cwd);
  const suite = (test.suite ?? []).filter(
    (name) => name !== test.filePath && name !== file && name !== "",
  );
  return [...(file ? [file] : []), ...suite, test.name].join(" > ");
}

/** Passing per-test durations in milliseconds from a validated CTRF report. */
export function ctrfTestRuntimes(
  report: CTRFReport,
  cwd?: string,
): Record<string, number> {
  const runtimes = new Map<string, number>();
  const seen = new Map<string, number>();
  for (const test of report.results.tests) {
    if (test.status !== "passed") continue;
    if (
      typeof test.duration !== "number" ||
      !Number.isFinite(test.duration) ||
      test.duration < 0
    ) {
      continue;
    }
    const base = ctrfTestLabel(test, cwd);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const key = count === 1 ? base : `${base} (#${count})`;
    runtimes.set(key, test.duration);
  }
  return Object.fromEntries(
    [...runtimes.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Distinct test files a validated CTRF report names, normalized against `cwd`. */
export function ctrfTestFileCount(report: CTRFReport, cwd?: string): number {
  const files = new Set<string>();
  for (const test of report.results.tests) {
    const file = normalizeFindingFile(test.filePath, cwd);
    if (file !== "") files.add(file);
  }
  return files.size;
}

/** Reads and validates one CTRF document with the reference implementation. */
export function parseCtrfReport(text: string): CTRFReport {
  const raw = parseReport(
    text,
    "CTRF report is not JSON",
    (t) => JSON.parse(t) as unknown,
  );
  const result = validate(raw);
  if (!result.valid) {
    const detail = result.errors?.map((error) => error.message).join("; ");
    throw new GateReportError(
      `CTRF report is invalid${detail ? `: ${detail}` : ""}`,
    );
  }
  return raw as CTRFReport;
}

/** The failures a validated CTRF report names, never its passing tests. */
export function ctrfFindings(
  check: string,
  report: CTRFReport,
  cwd?: string,
): Finding[] {
  const tool = report.results.tool.name || "ctrf";
  const findings: Finding[] = [];
  for (const test of report.results.tests) {
    if (test.status !== "failed" && test.status !== "other") continue;
    const file = normalizeFindingFile(test.filePath, cwd);
    const suite = (test.suite ?? [])
      .filter((name) => name !== test.filePath && name !== file && name !== "")
      .map((name) => normalizeFindingFile(name, cwd));
    const rule = [...suite, test.name].join(" > ");
    const testId =
      test.testId === undefined
        ? undefined
        : normalizeFindingFile(test.testId, cwd);
    findings.push(
      makeFinding(
        {
          check,
          tool,
          ...(file ? { file } : {}),
          ...(test.line !== undefined ? { line: test.line } : {}),
          rule,
          severity: "error",
          message: test.message ?? test.trace ?? test.name,
        },
        testId,
      ),
    );
  }
  for (const error of report.results.errors ?? []) {
    findings.push(
      makeFinding({
        check,
        tool,
        rule: "ctrf-error",
        severity: "error",
        message: error.message ?? error.trace ?? "CTRF run error",
      }),
    );
  }
  return findings;
}
