import { describe, expect, it } from "bun:test";
import {
  failedFiles,
  failedTests,
  mergeJunitReports,
  parseJunit,
} from "../../../src/core/checks/junit.js";

/** bun's report: the file is on both the suite and each case. */
const BUN = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="2" failures="1">
  <testsuite name="test/red.test.ts" file="test/red.test.ts" tests="2" failures="1">
    <testcase name="suite > passes alpha" classname="" file="test/red.test.ts" />
    <testcase name="suite > fails beta" classname="" file="test/red.test.ts">
      <failure type="AssertionError" message="expect(received).toBe(expected)">stack</failure>
    </testcase>
  </testsuite>
</testsuites>
`;

/** pytest's report: no file attribute; `classname` names the module. */
const PYTEST = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="1" failures="1" skipped="0" tests="3">
    <testcase classname="tests.test_calc" name="test_add" time="0.001" />
    <testcase classname="tests.test_calc" name="test_sub" time="0.002">
      <failure message="assert 1 == 2">tests/test_calc.py:9: AssertionError</failure>
    </testcase>
    <testcase classname="tests.test_calc" name="test_div" time="0.003">
      <error message="ZeroDivisionError">tests/test_calc.py:14: ZeroDivisionError</error>
    </testcase>
  </testsuite>
</testsuites>
`;

/** jest-junit's report: the classname is the test file. */
const JEST = `<testsuites name="jest tests" tests="2" failures="1">
  <testsuite name="sum" errors="0" failures="1" skipped="0" tests="2">
    <testcase classname="src/sum.test.js" name="sum &#8250; adds" time="0.01" />
    <testcase classname="src/sum.test.js" name="sum &#8250; subtracts" time="0.01">
      <failure>Expected: 1 Received: 2</failure>
    </testcase>
  </testsuite>
</testsuites>
`;

/** libtest/cargo's report, rooted at the suite rather than a `testsuites`. */
const CARGO = `<testsuite name="pkg" tests="2" failures="1">
  <testcase name="tests::alpha" classname="pkg" time="0.001" />
  <testcase name="tests::beta" classname="pkg" time="0.002">
    <failure message="panicked">thread panicked</failure>
  </testcase>
</testsuite>
`;

describe("parseJunit", () => {
  it("reads bun's report and names each failed file and test", () => {
    const report = parseJunit(BUN);
    expect(report.cases).toEqual([
      {
        name: "suite > passes alpha",
        status: "pass",
        file: "test/red.test.ts",
      },
      { name: "suite > fails beta", status: "fail", file: "test/red.test.ts" },
    ]);
    expect(report.suiteFailed).toBe(true);
    expect(failedFiles(report)).toEqual(["test/red.test.ts"]);
    expect(failedTests(report)).toEqual([
      "test/red.test.ts > suite > fails beta",
    ]);
  });

  it("reads a pytest-shaped report: classname is the file, error is a failure", () => {
    const report = parseJunit(PYTEST);
    expect(report.cases).toEqual([
      {
        name: "test_add",
        status: "pass",
        file: "tests.test_calc",
        durationMs: 1,
      },
      {
        name: "test_sub",
        status: "fail",
        file: "tests.test_calc",
        durationMs: 2,
      },
      {
        name: "test_div",
        status: "fail",
        file: "tests.test_calc",
        durationMs: 3,
      },
    ]);
    expect(failedTests(report)).toEqual([
      "tests.test_calc > test_sub",
      "tests.test_calc > test_div",
    ]);
  });

  it("reads jest-junit's and cargo's reports", () => {
    expect(parseJunit(JEST).cases).toEqual([
      {
        name: "sum › adds",
        status: "pass",
        file: "src/sum.test.js",
        durationMs: 10,
      },
      {
        name: "sum › subtracts",
        status: "fail",
        file: "src/sum.test.js",
        durationMs: 10,
      },
    ]);
    expect(parseJunit(CARGO).cases).toEqual([
      { name: "tests::alpha", status: "pass", file: "pkg", durationMs: 1 },
      { name: "tests::beta", status: "fail", file: "pkg", durationMs: 2 },
    ]);
  });

  it("keeps a suite-level failure even when it names no case", () => {
    const report = parseJunit(
      '<testsuite name="broken"><failure message="collect failed">x</failure></testsuite>',
    );
    expect(report.cases).toEqual([]);
    expect(report.suiteFailed).toBe(true);
  });

  it("parses non-negative finite testcase time attributes into durationMs", () => {
    const report = parseJunit(
      '<testsuites><testsuite name="t" file="test/a.test.ts">' +
        '<testcase name="positive" file="test/a.test.ts" time="1.25" />' +
        '<testcase name="zero" file="test/a.test.ts" time="0" />' +
        '<testcase name="negative" file="test/a.test.ts" time="-0.5" />' +
        '<testcase name="bad" file="test/a.test.ts" time="nope" />' +
        '<testcase name="absent" file="test/a.test.ts" />' +
        "</testsuite></testsuites>",
    );
    expect(report.cases).toEqual([
      {
        name: "positive",
        status: "pass",
        file: "test/a.test.ts",
        durationMs: 1250,
      },
      { name: "zero", status: "pass", file: "test/a.test.ts", durationMs: 0 },
      { name: "negative", status: "pass", file: "test/a.test.ts" },
      { name: "bad", status: "pass", file: "test/a.test.ts" },
      { name: "absent", status: "pass", file: "test/a.test.ts" },
    ]);
  });

  it("reads a skipped case as skip, not as a pass", () => {
    const report = parseJunit(
      '<testsuites><testsuite name="a" file="test/a.test.ts">' +
        '<testcase name="runs" file="test/a.test.ts" />' +
        '<testcase name="waits" file="test/a.test.ts"><skipped /></testcase>' +
        "</testsuite></testsuites>",
    );
    expect(report.cases).toEqual([
      { name: "runs", status: "pass", file: "test/a.test.ts" },
      { name: "waits", status: "skip", file: "test/a.test.ts" },
    ]);
    expect(failedFiles(report)).toEqual([]);
  });

  it("flags TimeoutError and untyped timeout failures, not other error types mentioning timed out", () => {
    const report = parseJunit(
      '<testsuites><testsuite name="test/timeout.test.ts" file="test/timeout.test.ts">' +
        '<testcase name="assertion mentions timed out" file="test/timeout.test.ts">' +
        '<failure type="AssertionError" message="expected false to be true: timed out">stack</failure>' +
        "</testcase>" +
        '<testcase name="error mentions timed out" file="test/timeout.test.ts">' +
        '<failure type="Error" message="timed out waiting for fixture">stack</failure>' +
        "</testcase>" +
        '<testcase name="acquire timeout error" file="test/timeout.test.ts">' +
        '<failure type="AcquireTimeoutError" message="test timed out after 5000ms">stack</failure>' +
        "</testcase>" +
        '<testcase name="lease wait timeout error" file="test/timeout.test.ts">' +
        '<failure type="LeaseWaitTimeoutError" message="test timed out after 5000ms">stack</failure>' +
        "</testcase>" +
        '<testcase name="test slot timeout error" file="test/timeout.test.ts">' +
        '<failure type="TestSlotTimeoutError" message="test timed out after 5000ms">stack</failure>' +
        "</testcase>" +
        '<testcase name="typed timeout" file="test/timeout.test.ts">' +
        '<failure type="TimeoutError" message="test timed out after 5000ms">timeout</failure>' +
        "</testcase>" +
        '<testcase name="untyped timeout" file="test/timeout.test.ts">' +
        '<failure message="test timed out after 5000ms">timeout</failure>' +
        "</testcase>" +
        "</testsuite></testsuites>",
    );
    expect(report.cases).toEqual([
      {
        name: "assertion mentions timed out",
        status: "fail",
        file: "test/timeout.test.ts",
      },
      {
        name: "error mentions timed out",
        status: "fail",
        file: "test/timeout.test.ts",
      },
      {
        name: "acquire timeout error",
        status: "fail",
        file: "test/timeout.test.ts",
      },
      {
        name: "lease wait timeout error",
        status: "fail",
        file: "test/timeout.test.ts",
      },
      {
        name: "test slot timeout error",
        status: "fail",
        file: "test/timeout.test.ts",
      },
      {
        name: "typed timeout",
        status: "fail",
        file: "test/timeout.test.ts",
        timedOut: true,
      },
      {
        name: "untyped timeout",
        status: "fail",
        file: "test/timeout.test.ts",
        timedOut: true,
      },
    ]);
  });

  it("rejects a malformed report instead of reading part of it", () => {
    expect(() => parseJunit("<testsuite><testcase")).toThrow();
  });
});

describe("mergeJunitReports", () => {
  it("recovers a timed-out case from the retry without hiding other failures", () => {
    const sweep = `<testsuites name="bun test" tests="4" failures="2">
      <testsuite name="test/flaky.test.ts" file="test/flaky.test.ts" tests="3" failures="2">
        <testcase name="flaky > times out" classname="" file="test/flaky.test.ts">
          <failure type="TimeoutError" message="test timed out after 5000ms">timeout</failure>
        </testcase>
        <testcase name="flaky > asserts" classname="" file="test/flaky.test.ts">
          <failure type="AssertionError" message="expect(received).toBe(expected)">stack</failure>
        </testcase>
        <testcase name="flaky > passes" classname="" file="test/flaky.test.ts" />
      </testsuite>
      <testsuite name="test/other.test.ts" file="test/other.test.ts" tests="1" failures="0">
        <testcase name="other > passes" classname="" file="test/other.test.ts" />
      </testsuite>
    </testsuites>`;
    const retry = `<testsuites name="bun test" tests="1" failures="0">
      <testsuite name="test/flaky.test.ts" file="test/flaky.test.ts" tests="1" failures="0">
        <testcase name="flaky > times out" classname="" file="test/flaky.test.ts" />
      </testsuite>
    </testsuites>`;

    const merged = mergeJunitReports(sweep, retry, [
      { file: "test/flaky.test.ts", name: "flaky > times out" },
    ]);
    const report = parseJunit(merged);

    expect(report.cases).toHaveLength(4);
    expect(report.cases).toEqual(
      expect.arrayContaining([
        {
          name: "flaky > times out",
          status: "pass",
          file: "test/flaky.test.ts",
        },
        { name: "flaky > asserts", status: "fail", file: "test/flaky.test.ts" },
        { name: "flaky > passes", status: "pass", file: "test/flaky.test.ts" },
        { name: "other > passes", status: "pass", file: "test/other.test.ts" },
      ]),
    );
    expect(report.suiteFailed).toBe(true);
    expect(failedTests(report)).toEqual([
      "test/flaky.test.ts > flaky > asserts",
    ]);

    const root = merged.match(/<testsuite[s]?\b[^>]*>/)?.[0];
    expect(root).toContain('tests="4"');
    expect(root).toContain('failures="1"');
  });
});
