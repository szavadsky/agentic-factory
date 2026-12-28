import { XML } from "bun";
import type { ParsedCase, ParsedJunit } from "./types.js";

export type { ParsedCase, ParsedJunit } from "./types.js";

function isJunitNode(
  value: string | XML.Node | XML.Comment | XML.ProcessingInstruction,
): value is XML.Node {
  return typeof value === "object" && "name" in value;
}

function isFailure(node: XML.Node): boolean {
  return node.name === "failure" || node.name === "error";
}

function isSkipped(node: XML.Node): boolean {
  return node.name === "skipped";
}

// Only a genuine timeout counts: exact `TimeoutError` or a word-bounded
// "timed out" / "timeout" phrase. Do not allow arbitrary prefixes (e.g.
// `AcquireTimeoutError`), and only use `message` when the failure is untyped.
const TIMEOUT_WORD_PATTERN = /\btimed? ?out\b/i;

function isTimeoutFailure(node: XML.Node): boolean {
  const type = (node.attributes.type ?? "").trim();
  if (type !== "") {
    return type === "TimeoutError" || TIMEOUT_WORD_PATTERN.test(type);
  }
  // Message fallback is only for untyped failures.
  const message = node.attributes.message ?? "";
  return TIMEOUT_WORD_PATTERN.test(message);
}

function caseStatus(node: XML.Node): {
  status: ParsedCase["status"];
  timedOut: boolean;
} {
  const children = node.children.filter(isJunitNode);
  const failures = children.filter(isFailure);
  if (failures.length > 0) {
    return { status: "fail", timedOut: failures.some(isTimeoutFailure) };
  }
  return {
    status: children.some(isSkipped) ? "skip" : "pass",
    timedOut: false,
  };
}

function hasFailure(node: XML.Node): boolean {
  return node.children.some(
    (child) => isJunitNode(child) && (isFailure(child) || hasFailure(child)),
  );
}

/**
 * Walks the document rather than slicing text: a case belongs to the nearest
 * enclosing suite's file, and falls back to its own `file`/`classname`, which
 * is how bun, pytest and jest-junit each name the file.
 */
function collectCases(
  node: XML.Node,
  inheritedFile: string | undefined,
  cases: ParsedCase[],
): void {
  if (node.name === "testcase") {
    const name = node.attributes.name;
    if (!name) return;
    const file =
      node.attributes.file || inheritedFile || node.attributes.classname;
    const { status, timedOut } = caseStatus(node);
    const timeSec = numericReportAttribute(node, "time");
    const parsed: ParsedCase = file ? { name, status, file } : { name, status };
    if (timeSec !== undefined && timeSec >= 0) {
      parsed.durationMs = timeSec * 1000;
    }
    if (timedOut) parsed.timedOut = true;
    cases.push(parsed);
    return;
  }
  const file = node.attributes.file || inheritedFile;
  for (const child of node.children) {
    if (isJunitNode(child)) collectCases(child, file, cases);
  }
}

/**
 * Reads one JUnit report, whatever runner wrote it. Throws a `SyntaxError` on a
 * malformed document: the tests-gate runner reports the red from its own lines
 * instead of using the report to name failures.
 */
export function parseJunit(xml: string): ParsedJunit {
  const root = XML.parse(xml, { compact: false });
  const cases: ParsedCase[] = [];
  collectCases(root, undefined, cases);
  return { cases, suiteFailed: hasFailure(root) };
}

type LocatedCase = {
  node: XML.Node;
  key: string;
  suites: XML.Node[];
};

function locateReportCases(
  node: XML.Node,
  inheritedFile: string | undefined,
  suites: XML.Node[],
  normalizeFile: (file: string) => string,
  out: LocatedCase[],
): void {
  if (node.name === "testcase") {
    const name = node.attributes.name;
    const file =
      node.attributes.file || inheritedFile || node.attributes.classname;
    if (name !== undefined && file !== undefined && file !== "") {
      out.push({
        node,
        key: `${normalizeFile(file)}\0${name}`,
        suites,
      });
    }
    return;
  }
  const file = node.attributes.file || inheritedFile;
  const childSuites = node.name === "testsuite" ? [...suites, node] : suites;
  for (const child of node.children) {
    if (isJunitNode(child)) {
      locateReportCases(child, file, childSuites, normalizeFile, out);
    }
  }
}

function numericReportAttribute(
  node: XML.Node,
  name: string,
): number | undefined {
  const raw = node.attributes[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function adjustSuiteMetric(
  suites: readonly XML.Node[],
  name: string,
  delta: number,
): void {
  if (delta === 0) return;
  for (const suite of suites) {
    const current = numericReportAttribute(suite, name);
    if (current !== undefined) suite.attributes[name] = String(current + delta);
  }
}

function replaceTestCaseNode(target: XML.Node, source: XML.Node): void {
  target.attributes = { ...source.attributes };
  target.children = [...source.children];
}

function refreshCaseCounts(node: XML.Node): {
  tests: number;
  failures: number;
  skipped: number;
} {
  if (node.name === "testcase") {
    const children = node.children.filter(isJunitNode);
    const names = new Set(children.map((child) => child.name));
    return {
      tests: 1,
      failures: names.has("failure") || names.has("error") ? 1 : 0,
      skipped: names.has("skipped") ? 1 : 0,
    };
  }
  let tests = 0;
  let failures = 0;
  let skipped = 0;
  for (const child of node.children) {
    if (!isJunitNode(child)) continue;
    const counts = refreshCaseCounts(child);
    tests += counts.tests;
    failures += counts.failures;
    skipped += counts.skipped;
  }
  if (node.name === "testsuite") {
    node.attributes.tests = String(tests);
    node.attributes.failures = String(failures);
    node.attributes.skipped = String(skipped);
  }
  return { tests, failures, skipped };
}

function replacementCases(
  retry: XML.Node,
  replacedKeys: ReadonlySet<string>,
  normalizeFile: (file: string) => string,
): Map<string, XML.Node> {
  const replacements = new Map<string, XML.Node>();
  const retryCases: LocatedCase[] = [];
  locateReportCases(retry, undefined, [], normalizeFile, retryCases);
  for (const entry of retryCases) {
    if (replacedKeys.has(entry.key)) {
      replacements.set(entry.key, entry.node);
    }
  }
  return replacements;
}

function applyCaseReplacements(
  sweep: XML.Node,
  replacements: Map<string, XML.Node>,
  normalizeFile: (file: string) => string,
): void {
  const sweepCases: LocatedCase[] = [];
  locateReportCases(sweep, undefined, [], normalizeFile, sweepCases);
  for (const entry of sweepCases) {
    const replacement = replacements.get(entry.key);
    if (replacement === undefined) continue;
    for (const metric of ["assertions", "time"] as const) {
      const before = numericReportAttribute(entry.node, metric);
      const after = numericReportAttribute(replacement, metric);
      if (before === undefined && after === undefined) continue;
      adjustSuiteMetric(entry.suites, metric, (after ?? 0) - (before ?? 0));
    }
    replaceTestCaseNode(entry.node, replacement);
    replacements.delete(entry.key);
  }
}

function updateReportTotals(root: XML.Node): void {
  const counts = refreshCaseCounts(root);
  if (root.name === "testsuites" || root.name === "testsuite") {
    const suites =
      root.name === "testsuite"
        ? [root]
        : root.children.filter(
            (child): child is XML.Node =>
              isJunitNode(child) && child.name === "testsuite",
          );
    let assertions = 0;
    let time = 0;
    for (const suite of suites) {
      assertions += numericReportAttribute(suite, "assertions") ?? 0;
      time += numericReportAttribute(suite, "time") ?? 0;
    }
    root.attributes.tests = String(counts.tests);
    root.attributes.assertions = String(assertions);
    root.attributes.failures = String(counts.failures);
    root.attributes.skipped = String(counts.skipped);
    root.attributes.time = String(time);
  }
}

/**
 * Merges a sweep report with a retry report case by case: each retried
 * `{ file, name }` case is replaced by the retry's testcase, every other case
 * and suite stays, and the suite and root totals are recomputed. `normalizeFile`
 * maps a report or selection path into one namespace so aliases match.
 */
export function mergeJunitReports(
  sweepXml: string,
  retryXml: string,
  replaced: readonly { file: string; name: string }[],
  normalizeFile: (file: string) => string = (file) => file,
): string {
  const sweep = XML.parse(sweepXml, { compact: false });
  const retry = XML.parse(retryXml, { compact: false });
  const replacedKeys = new Set(
    replaced.map((entry) => `${normalizeFile(entry.file)}\0${entry.name}`),
  );
  const replacements = replacementCases(retry, replacedKeys, normalizeFile);
  applyCaseReplacements(sweep, replacements, normalizeFile);
  updateReportTotals(sweep);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${XML.stringify(sweep, null, 2)}\n`;
}

/** Files whose cases failed, in report order; empty when no report was read. */
export function failedFiles(report: ParsedJunit | undefined): string[] {
  const files = new Set<string>();
  for (const c of report?.cases ?? []) {
    if (c.status === "fail" && c.file) files.add(c.file);
  }
  return [...files];
}

/** True when any parsed case failed due to a timeout. */
export function hasTimeout(report: ParsedJunit | undefined): boolean {
  return Boolean(report?.cases.some((c) => c.timedOut));
}

/** `file > test name` per failed case, `test: name` when the file is unknown. */
export function failedTests(report: ParsedJunit | undefined): string[] {
  return (report?.cases ?? [])
    .filter((c) => c.status === "fail")
    .map((c) => (c.file ? `${c.file} > ${c.name}` : `test: ${c.name}`));
}
