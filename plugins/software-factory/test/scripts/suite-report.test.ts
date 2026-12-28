import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  deliverSuiteReport,
  formatSkippedOnlyFiles,
  normalizeReportFile,
  reportFileSetProblem,
  selectedSuiteFiles,
  skippedOnlyFiles,
  timedOutCases,
  unresolvedRetryCases,
  verifySuiteReport,
} from "../../scripts/suite-report.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { makeTmp } from "../helpers/tmp.js";
import { report } from "./suite-report-helpers.js";

const PKG = "/work/plugins/software-factory";

describe("normalized suite report file sets", () => {
  it("normalizes Windows separators, ./ and equivalent package prefixes", () => {
    expect(normalizeReportFile("./test/a.test.ts", PKG)).toBe("test/a.test.ts");
    expect(normalizeReportFile("test\\a.test.ts", PKG)).toBe("test/a.test.ts");
    expect(
      normalizeReportFile("plugins/software-factory/test/a.test.ts", PKG),
    ).toBe("test/a.test.ts");
    expect(
      normalizeReportFile(
        "C:\\other-worktree\\plugins\\software-factory\\test\\a.test.ts",
        "C:\\work\\plugins\\software-factory",
      ),
    ).toBe("test/a.test.ts");
  });

  it("compares the whole normalized set, so aliases cannot mask an omitted file", () => {
    const options = { base: PKG, label: "suite fast", reportRel: "r.xml" };
    const selected = ["test/a.test.ts", "test/b.test.ts"];
    expect(
      reportFileSetProblem(
        parseJunit(
          report([
            ["./test/a.test.ts", "a"],
            ["test\\b.test.ts", "b"],
          ]),
        ),
        selected,
        options,
      ),
    ).toBeUndefined();

    const aliasedDuplicate = reportFileSetProblem(
      parseJunit(
        report([
          ["test/a.test.ts", "a"],
          ["./test/a.test.ts", "a again"],
        ]),
      ),
      selected,
      options,
    );
    expect(aliasedDuplicate).toContain(
      "tests gate: short file set: 1 of 2 files for suite fast",
    );
    expect(aliasedDuplicate).toContain("missing: test/b.test.ts");
  });

  it("rejects a case-free file and equal-count substitutions", () => {
    const options = { base: PKG, label: "suite fast", reportRel: "r.xml" };
    const noCases = `<testsuites><testsuite name="test/a.test.ts" file="test/a.test.ts" tests="0"/></testsuites>`;
    expect(
      reportFileSetProblem(parseJunit(noCases), ["test/a.test.ts"], options),
    ).toContain("missing: test/a.test.ts");

    const substituted = reportFileSetProblem(
      parseJunit(
        report([
          ["test/a.test.ts", "a"],
          ["test/c.test.ts", "c"],
        ]),
      ),
      ["test/a.test.ts", "test/b.test.ts"],
      options,
    );
    expect(substituted).toContain("short file set: 2 of 2 files");
    expect(substituted).toContain("missing: test/b.test.ts");
    expect(substituted).toContain("extra: test/c.test.ts");
  });

  it("selects suite files minus declared skips and distinguishes all-skipped", () => {
    expect(
      selectedSuiteFiles(
        ["test/a.test.ts", "test/b.test.ts"],
        ["plugins/software-factory/test/b.test.ts"],
        PKG,
      ),
    ).toEqual(["test/a.test.ts"]);
    const skippedAll = selectedSuiteFiles(
      ["test/a.test.ts", "test/b.test.ts"],
      [
        "plugins/software-factory/test/a.test.ts",
        "plugins/software-factory/test/b.test.ts",
      ],
      PKG,
    );
    expect(skippedAll).toEqual([]);
    const dir = makeTmp("suite-report-skip-");
    const missing = path.join(dir, "absent.xml");
    expect(
      verifySuiteReport({
        reportPath: missing,
        selected: skippedAll,
        base: PKG,
        label: "suite fast",
        reportRel: "absent.xml",
        allSkipped: true,
      }),
    ).toEqual({ status: "skipped" });
    expect(
      verifySuiteReport({
        reportPath: missing,
        selected: skippedAll,
        base: PKG,
        label: "suite fast",
        reportRel: "absent.xml",
      }).status,
    ).toBe("failed");
  });
});

describe("report boundary", () => {
  it("fails missing, unreadable and equal-count wrong reports and never leaves a stale target", () => {
    const dir = makeTmp("suite-report-boundary-");
    const reportPath = path.join(dir, "fresh.xml");
    const declared = path.join(dir, "out", "junit.xml");
    const options = {
      reportPath,
      declaredPath: declared,
      selected: ["test/a.test.ts", "test/b.test.ts"],
      base: PKG,
      label: "suite fast",
      reportRel: "fresh.xml",
    };
    fs.mkdirSync(path.dirname(declared), { recursive: true });
    fs.writeFileSync(declared, report([["test/a.test.ts", "a"]]));

    const missing = deliverSuiteReport(options);
    expect(missing.status).toBe("failed");
    expect(missing).toMatchObject({
      message: expect.stringContaining("missing report"),
    });
    expect(fs.existsSync(declared)).toBe(false);

    fs.writeFileSync(reportPath, "<testsuites><testcase");
    const unreadable = deliverSuiteReport(options);
    expect(unreadable.status).toBe("failed");
    expect(unreadable).toMatchObject({
      message: expect.stringContaining("unreadable report"),
    });

    fs.writeFileSync(
      reportPath,
      report([
        ["./test/a.test.ts", "a"],
        ["test/c.test.ts", "c"],
      ]),
    );
    const wrong = deliverSuiteReport(options);
    expect(wrong.status).toBe("failed");
    expect(wrong).toMatchObject({
      message: expect.stringContaining("missing: test/b.test.ts"),
    });
    expect(fs.existsSync(declared)).toBe(false);

    fs.writeFileSync(
      reportPath,
      report([
        ["./test/a.test.ts", "a"],
        ["test\\b.test.ts", "b"],
      ]),
    );
    const ok = deliverSuiteReport(options);
    expect(ok).toEqual({ status: "ok", files: 2 });
    expect(fs.readFileSync(declared, "utf8")).toBe(
      fs.readFileSync(reportPath, "utf8"),
    );
  });

  it("requires an executed case in the run while allowing skipped-only files that reported cases", () => {
    const dir = makeTmp("suite-report-executed-");
    const reportPath = path.join(dir, "fresh.xml");
    const declared = path.join(dir, "out", "junit.xml");
    const base = {
      reportPath,
      declaredPath: declared,
      selected: ["test/a.test.ts", "test/b.test.ts"],
      base: PKG,
      label: "suite fast",
      reportRel: "fresh.xml",
    };
    fs.mkdirSync(path.dirname(declared), { recursive: true });
    fs.writeFileSync(declared, report([["test/a.test.ts", "stale"]]));

    fs.writeFileSync(
      reportPath,
      report([
        ["test/a.test.ts", "a", false, true],
        ["test/b.test.ts", "b", false, true],
      ]),
    );
    const skippedOnly = deliverSuiteReport({
      ...base,
      requireExecuted: true,
    });
    expect(skippedOnly.status).toBe("failed");
    expect(skippedOnly).toMatchObject({
      message: expect.stringContaining("no executed cases for suite fast"),
    });
    expect(fs.existsSync(declared)).toBe(false);

    const probe = deliverSuiteReport(base);
    expect(probe).toEqual({
      status: "ok",
      files: 2,
      skippedOnly: ["test/a.test.ts", "test/b.test.ts"],
    });

    fs.writeFileSync(
      reportPath,
      report([
        ["test/a.test.ts", "a"],
        ["test/b.test.ts", "b", false, true],
      ]),
    );
    const partlyExecuted = deliverSuiteReport({
      ...base,
      requireExecuted: true,
    });
    expect(partlyExecuted).toEqual({
      status: "ok",
      files: 2,
      skippedOnly: ["test/b.test.ts"],
    });
    expect(fs.readFileSync(declared, "utf8")).toBe(
      fs.readFileSync(reportPath, "utf8"),
    );

    fs.writeFileSync(reportPath, report([["test/a.test.ts", "a"]]));
    const missingFileCases = deliverSuiteReport({
      ...base,
      requireExecuted: true,
    });
    expect(missingFileCases.status).toBe("failed");
    expect(missingFileCases).toMatchObject({
      message: expect.stringContaining("missing: test/b.test.ts"),
    });
    expect(fs.existsSync(declared)).toBe(false);
  });

  it("lists only files that reported cases and skipped them all", () => {
    const parsed = parseJunit(
      report([
        ["test/c.test.ts", "c skip", false, true],
        ["test/a.test.ts", "a skip", false, true],
        ["test/d.test.ts", "d skip", false, true],
        ["test/d.test.ts", "d fail", true],
        ["test/e.test.ts", "e skip", false, true],
        ["test/e.test.ts", "e pass"],
      ]),
    );
    expect(skippedOnlyFiles(parsed, undefined, PKG)).toEqual([
      "test/a.test.ts",
      "test/c.test.ts",
    ]);
    expect(
      skippedOnlyFiles(
        parsed,
        ["test/c.test.ts", "test/missing.test.ts", "test/e.test.ts"],
        PKG,
      ),
    ).toEqual(["test/c.test.ts"]);
    expect(
      formatSkippedOnlyFiles("suite fast", [
        "test/a.test.ts",
        "test/c.test.ts",
      ]),
    ).toBe(
      "tests gate: skipped-only file(s) for suite fast: test/a.test.ts, test/c.test.ts",
    );
  });

  it("reports failed sweep cases not executed again on retry", () => {
    const sweep = parseJunit(
      report([
        ["test/a.test.ts", "x", true],
        ["test/a.test.ts", "y", "timeout"],
        ["test/b.test.ts", "z", "timeout"],
      ]),
    );
    const retry = parseJunit(
      report([
        ["test/a.test.ts", "x"],
        ["test/a.test.ts", "y", false, true],
        ["test/b.test.ts", "z again"],
      ]),
    );
    const expected = timedOutCases(sweep, PKG);
    expect(expected.map((entry) => entry.label)).toEqual([
      "test/a.test.ts > y",
      "test/b.test.ts > z",
    ]);
    expect(unresolvedRetryCases(expected, retry, PKG)).toEqual([
      "test/a.test.ts > y",
      "test/b.test.ts > z",
    ]);

    const resolvedRetry = parseJunit(
      report([
        ["test/a.test.ts", "x"],
        ["test/a.test.ts", "y", true],
        ["test\\b.test.ts", "z"],
      ]),
    );
    expect(unresolvedRetryCases(expected, resolvedRetry, PKG)).toEqual([]);
  });
});
