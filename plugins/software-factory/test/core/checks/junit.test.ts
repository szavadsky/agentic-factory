import { describe, expect, it } from "bun:test";
import {
  failedFiles,
  failedTests,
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
      { name: "test_add", status: "pass", file: "tests.test_calc" },
      { name: "test_sub", status: "fail", file: "tests.test_calc" },
      { name: "test_div", status: "fail", file: "tests.test_calc" },
    ]);
    expect(failedTests(report)).toEqual([
      "tests.test_calc > test_sub",
      "tests.test_calc > test_div",
    ]);
  });

  it("reads jest-junit's and cargo's reports", () => {
    expect(parseJunit(JEST).cases).toEqual([
      { name: "sum › adds", status: "pass", file: "src/sum.test.js" },
      { name: "sum › subtracts", status: "fail", file: "src/sum.test.js" },
    ]);
    expect(parseJunit(CARGO).cases).toEqual([
      { name: "tests::alpha", status: "pass", file: "pkg" },
      { name: "tests::beta", status: "fail", file: "pkg" },
    ]);
  });

  it("keeps a suite-level failure even when it names no case", () => {
    const report = parseJunit(
      '<testsuite name="broken"><failure message="collect failed">x</failure></testsuite>',
    );
    expect(report.cases).toEqual([]);
    expect(report.suiteFailed).toBe(true);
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

  it("rejects a malformed report instead of reading part of it", () => {
    expect(() => parseJunit("<testsuite><testcase")).toThrow();
  });
});
