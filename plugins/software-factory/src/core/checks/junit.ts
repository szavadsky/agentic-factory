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

const TIMEOUT_PATTERN = /\btimed? ?out\b/i;

function isTimeoutFailure(node: XML.Node): boolean {
  const type = node.attributes.type ?? "";
  if (type === "TimeoutError") return true;
  const message = node.attributes.message ?? "";
  return TIMEOUT_PATTERN.test(type) || TIMEOUT_PATTERN.test(message);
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
    const parsed: ParsedCase = file ? { name, status, file } : { name, status };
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

/** The suite elements a report holds: bun wraps one per file in testsuites. */
function reportSuites(root: XML.Node): XML.Node[] {
  if (root.name === "testsuite") return [root];
  return root.children.filter(
    (child): child is XML.Node =>
      isJunitNode(child) && child.name === "testsuite",
  );
}

function suiteCases(suite: XML.Node, cases: XML.Node[]): void {
  for (const child of suite.children) {
    if (!isJunitNode(child)) continue;
    if (child.name === "testcase") cases.push(child);
    else suiteCases(child, cases);
  }
}

/**
 * Merges a sweep report with the retry report: the suites of the retried files
 * are replaced by the retry's, and the root totals are recomputed. `normalizeFile`
 * maps a report or selection path into one namespace so aliases replace the
 * same suite.
 */
export function mergeJunitReports(
  sweepXml: string,
  retryXml: string,
  replaced: readonly string[],
  normalizeFile: (file: string) => string = (file) => file,
): string {
  const sweep = XML.parse(sweepXml, { compact: false });
  const retry = XML.parse(retryXml, { compact: false });
  const replacedFiles = new Set(replaced.map(normalizeFile));
  const kept = reportSuites(sweep).filter((suite) => {
    const file = suite.attributes.file ?? suite.attributes.name;
    return file === undefined || !replacedFiles.has(normalizeFile(file));
  });
  const suites = [...kept, ...reportSuites(retry)];
  const cases: XML.Node[] = [];
  for (const suite of suites) suiteCases(suite, cases);
  let failures = 0;
  let skipped = 0;
  for (const c of cases) {
    const names = new Set(
      c.children.filter(isJunitNode).map((child) => child.name),
    );
    if (names.has("failure") || names.has("error")) failures++;
    if (names.has("skipped")) skipped++;
  }
  let assertions = 0;
  let time = 0;
  for (const suite of suites) {
    assertions += Number(suite.attributes.assertions ?? 0);
    time += Number(suite.attributes.time ?? 0);
  }
  const root: XML.Node = {
    name: "testsuites",
    attributes: {
      ...sweep.attributes,
      tests: String(cases.length),
      assertions: String(assertions),
      failures: String(failures),
      skipped: String(skipped),
      time: String(time),
    },
    children: suites.flatMap((suite) => ["\n  ", suite]),
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n${XML.stringify(root, null, 2)}\n`;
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
