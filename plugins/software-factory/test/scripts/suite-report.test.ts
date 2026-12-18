import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  deliverSuiteReport,
  normalizeReportFile,
  reportFileSetProblem,
  selectedSuiteFiles,
  verifySuiteReport,
} from "../../scripts/suite-report.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { loadSuites } from "../../scripts/test-suites.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const PKG = "/work/plugins/software-factory";

function report(cases: Array<[string, string, boolean?, boolean?]>): string {
  const suites = cases.map(([file, name, fail, skip]) => {
    const body = skip
      ? "<skipped />"
      : fail
        ? '<failure message="boom">boom</failure>'
        : "";
    return `  <testsuite name="${file}" file="${file}"><testcase name="${name}" file="${file}">${body}</testcase></testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`;
}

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

  it("requires an executed case only when the caller asks for the suite floor", () => {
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
    expect(probe).toEqual({ status: "ok", files: 2 });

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
    expect(partlyExecuted).toEqual({ status: "ok", files: 2 });
  });
});

const SHIM = [
  'import fs from "node:fs";',
  "const args = process.argv.slice(2);",
  'const prefix = "--reporter-outfile=";',
  'const outfile = args.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? "";',
  'const log = process.env.SHIM_LOG ?? "";',
  'fs.appendFileSync(log, args.join(" ") + "\\n");',
  'const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;',
  "const xml = calls === 1 ? process.env.SHIM_SWEEP_XML : process.env.SHIM_RETRY_XML;",
  "if (xml) fs.writeFileSync(outfile, xml);",
  'const exit = calls === 1 ? (process.env.SHIM_SWEEP_EXIT ?? process.env.SHIM_EXIT ?? "0") : (process.env.SHIM_RETRY_EXIT ?? process.env.SHIM_EXIT ?? "0");',
  "process.exit(Number(exit));",
].join("\n");

let calls = 0;
function runnerEnv(
  dir: string,
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_SKIP_TESTS_PATH",
    "FACTORY_SKIP_TESTS_EXCEPT",
    "FACTORY_GATE_CPUS",
    "FACTORY_TEST_SLOT_HELD",
  ]) {
    delete env[key];
  }
  return {
    ...env,
    FACTORY_TEST_SLOTS: "1",
    FACTORY_TEST_SLOT_DIR: path.join(dir, "slots"),
    PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    SHIM_LOG: path.join(dir, `calls-${calls++}.log`),
    ...extra,
  };
}

function runRunner(
  dir: string,
  args: string[],
  extra: Record<string, string | undefined>,
): { code: number; output: string; log: string } {
  const env = runnerEnv(dir, extra);
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
  return {
    code: result.status ?? -1,
    output: `${result.stdout}${result.stderr}`,
    log: env.SHIM_LOG as string,
  };
}

describe("tests gate runner report integrity", () => {
  it("fails green runs with missing, stale, unreadable, short, extra or substituted reports", () => {
    const dir = makeTmp("suite-report-runner-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "out", "junit.xml");
    const run = (args: string[], extra: Record<string, string | undefined>) =>
      runRunner(dir, args, { FACTORY_JUNIT_PATH: reportPath, ...extra });
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });

    fs.writeFileSync(reportPath, report([["a.test.ts", "stale", true]]));
    const stale = run(["a.test.ts"], { SHIM_EXIT: "0" });
    expect(stale.code).toBe(1);
    expect(stale.output).toContain("missing report");
    expect(fs.existsSync(reportPath)).toBe(false);

    const unreadable = run(["a.test.ts"], {
      SHIM_SWEEP_XML: "<testsuites><testcase",
      SHIM_EXIT: "0",
    });
    expect(unreadable.code).toBe(1);
    expect(unreadable.output).toContain("unreadable report");

    const short = run(["a.test.ts", "b.test.ts"], {
      SHIM_SWEEP_XML: report([["a.test.ts", "a"]]),
      SHIM_EXIT: "0",
    });
    expect(short.code).toBe(1);
    expect(short.output).toContain("short file set: 1 of 2 files");
    expect(short.output).toContain("missing: b.test.ts");

    const extra = run(["a.test.ts"], {
      SHIM_SWEEP_XML: report([
        ["a.test.ts", "a"],
        ["b.test.ts", "b"],
      ]),
      SHIM_EXIT: "0",
    });
    expect(extra.code).toBe(1);
    expect(extra.output).toContain("extra file set");

    const substituted = run(["a.test.ts", "b.test.ts"], {
      SHIM_SWEEP_XML: report([
        ["a.test.ts", "a"],
        ["c.test.ts", "c"],
      ]),
      SHIM_EXIT: "0",
    });
    expect(substituted.code).toBe(1);
    expect(substituted.output).toContain("short file set: 2 of 2 files");
    expect(substituted.output).toContain("missing: b.test.ts");
    expect(substituted.output).toContain("extra: c.test.ts");

    const aliased = run(["a.test.ts", "b.test.ts"], {
      SHIM_SWEEP_XML: report([
        ["./a.test.ts", "a"],
        ["a.test.ts", "a again"],
      ]),
      SHIM_EXIT: "0",
    });
    expect(aliased.code).toBe(1);
    expect(aliased.output).toContain("short file set: 1 of 2 files");

    const accepted = run(["a.test.ts"], {
      SHIM_SWEEP_XML: report([["./a.test.ts", "a"]]),
      SHIM_EXIT: "0",
    });
    expect(accepted.code).toBe(0);
  });

  it("fails a green retry that does not account for the failed files", () => {
    const dir = makeTmp("suite-report-retry-bad-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const flakes = path.join(dir, "flakes.json");
    const result = runRunner(dir, ["test/a.test.ts", "test/b.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_FLAKE_PATH: flakes,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([
        ["test/a.test.ts", "fails", true],
        ["test/b.test.ts", "passes"],
      ]),
      SHIM_RETRY_EXIT: "0",
      SHIM_RETRY_XML: report([["test/b.test.ts", "passes"]]),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("retry for focused run");
    expect(result.output).toContain("missing: test/a.test.ts");
    expect(fs.existsSync(flakes)).toBe(false);
    const kept = parseJunit(fs.readFileSync(reportPath, "utf8")).cases;
    expect(kept.map((c) => `${c.file}:${c.name}:${c.status}`)).toEqual([
      "test/a.test.ts:fails:fail",
      "test/b.test.ts:passes:pass",
    ]);
  });

  it("fails a green retry whose report is missing", () => {
    const dir = makeTmp("suite-report-retry-missing-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const result = runRunner(dir, ["test/a.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([["test/a.test.ts", "fails", true]]),
      SHIM_RETRY_EXIT: "0",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("missing report");
    expect(result.output).toContain("retry for focused run");
  });

  it("replaces only failed files on a green retry, retaining other cases and flake evidence", () => {
    const dir = makeTmp("suite-report-retry-ok-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const flakes = path.join(dir, "flakes.json");
    const result = runRunner(dir, ["test/a.test.ts", "test/b.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_FLAKE_PATH: flakes,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([
        ["test/a.test.ts", "fails", true],
        ["test/b.test.ts", "passes"],
      ]),
      SHIM_RETRY_EXIT: "0",
      SHIM_RETRY_XML: report([["test\\a.test.ts", "fails"]]),
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("re-running 1 failed file(s) once");
    const xml = fs.readFileSync(reportPath, "utf8");
    const cases = parseJunit(xml)
      .cases.map(
        (c) =>
          `${normalizeReportFile(c.file ?? "", dir)}:${c.name}:${c.status}`,
      )
      .sort();
    expect(cases).toEqual([
      "test/a.test.ts:fails:pass",
      "test/b.test.ts:passes:pass",
    ]);
    expect(xml).toContain('tests="2"');
    expect(xml).toContain('failures="0"');
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      file: "test/a.test.ts",
      test: "fails",
    });
  });

  it("keeps an explicit all-skipped selection distinct from execution", () => {
    const dir = makeTmp("suite-report-all-skipped-");
    writeStubExecutable(dir, "bun", SHIM);
    const skip = path.join(dir, "skip.json");
    fs.writeFileSync(
      skip,
      JSON.stringify([
        { tests: ["a.test.ts"], cause: "x", concernSeq: 1, repairSlug: "r" },
      ]),
    );
    const reportPath = path.join(dir, "junit.xml");
    fs.writeFileSync(reportPath, report([["a.test.ts", "stale", true]]));
    const result = runRunner(dir, ["a.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("disabled by the CI/CD skip list");
    expect(fs.existsSync(reportPath)).toBe(false);
    expect(fs.existsSync(result.log)).toBe(false);
  });

  it("preserves an explicit file probe whose cases are all skipped", () => {
    const dir = makeTmp("suite-report-probe-skipped-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const result = runRunner(dir, ["a.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      SHIM_EXIT: "0",
      SHIM_SWEEP_XML: report([["a.test.ts", "a", false, true]]),
    });
    expect(result.code).toBe(0);
  }, 60_000);

  it("fails a named suite whose every file is skip-listed, without invoking bun or leaving stale XML", () => {
    const dir = makeTmp("suite-report-suite-all-skipped-");
    writeStubExecutable(dir, "bun", SHIM);
    const fast = loadSuites(path.resolve(import.meta.dir, "../..")).find(
      (suite) => suite.name === "fast",
    );
    if (!fast) throw new Error("fixture manifest has no fast suite");
    const skip = path.join(dir, "skip.json");
    fs.writeFileSync(
      skip,
      JSON.stringify([
        { tests: fast.files, cause: "x", concernSeq: 1, repairSlug: "r" },
      ]),
    );
    const reportPath = path.join(dir, "junit.xml");
    fs.writeFileSync(reportPath, report([["a.test.ts", "stale", true]]));
    const result = runRunner(dir, ["--suite", "fast"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("suite fast");
    expect(result.output).toContain("disabled by the CI/CD skip list");
    expect(fs.existsSync(reportPath)).toBe(false);
    expect(fs.existsSync(result.log)).toBe(false);
  }, 60_000);
});
