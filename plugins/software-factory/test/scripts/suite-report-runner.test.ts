import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeReportFile } from "../../scripts/suite-report.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { loadSuites } from "../../src/core/test-suites.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { report } from "./suite-report-helpers.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

const SHIM = [
  'import fs from "node:fs";',
  "const args = process.argv.slice(2);",
  'const prefix = "--reporter-outfile=";',
  'const outfile = args.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? "";',
  'const log = process.env.SHIM_LOG ?? "";',
  'fs.appendFileSync(log, args.join(" ") + "\\n");',
  'const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;',
  "const retryByCall = process.env.SHIM_RETRY_XML_BY_CALL ? JSON.parse(process.env.SHIM_RETRY_XML_BY_CALL) : {};",
  "const xml = calls === 1 ? process.env.SHIM_SWEEP_XML : (retryByCall[calls] ?? process.env.SHIM_RETRY_XML);",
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
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
    "FACTORY_TIMEOUT_ATTEMPTS",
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
        ["test/a.test.ts", "fails", "timeout"],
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
      SHIM_SWEEP_XML: report([["test/a.test.ts", "fails", "timeout"]]),
      SHIM_RETRY_EXIT: "0",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("missing report");
    expect(result.output).toContain("retry for focused run");
  });

  it("replaces only the timed-out case on a green retry, retaining other cases and flake evidence", () => {
    const dir = makeTmp("suite-report-retry-ok-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const flakes = path.join(dir, "flakes.json");
    const result = runRunner(dir, ["test/a.test.ts", "test/b.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_FLAKE_PATH: flakes,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([
        ["test/a.test.ts", "fails", "timeout"],
        ["test/b.test.ts", "passes"],
      ]),
      SHIM_RETRY_EXIT: "0",
      SHIM_RETRY_XML: report([["test\\a.test.ts", "fails"]]),
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain(
      "re-running 1 timed-out case(s) (attempt 2/3)",
    );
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

  it("passes a named suite with a skipped-only file while listing it, and fails all-skipped or caseless files", () => {
    const dir = makeTmp("suite-report-suite-executed-");
    writeStubExecutable(dir, "bun", SHIM);
    const fast = loadSuites(path.resolve(import.meta.dir, "../..")).find(
      (suite) => suite.name === "fast",
    );
    if (!fast) throw new Error("fixture manifest has no fast suite");
    const kept = [
      "test/cli/log-level.test.ts",
      "test/core/canonical-path.test.ts",
    ];
    const skip = path.join(dir, "skip.json");
    fs.writeFileSync(
      skip,
      JSON.stringify([
        {
          tests: fast.files.filter((file) => !kept.includes(file)),
          cause: "x",
          concernSeq: 1,
          repairSlug: "r",
        },
      ]),
    );
    const reportPath = path.join(dir, "junit.xml");
    const partlySkipped = runRunner(dir, ["--suite", "fast"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
      SHIM_SWEEP_XML: report([
        ["test/cli/log-level.test.ts", "passes"],
        ["test/core/canonical-path.test.ts", "skipped only", false, true],
      ]),
    });
    expect(partlySkipped.code).toBe(0);
    expect(partlySkipped.output).toContain(
      "tests gate: skipped-only file(s) for suite fast: test/core/canonical-path.test.ts",
    );

    const allSkipped = runRunner(dir, ["--suite", "fast"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
      SHIM_SWEEP_XML: report([
        ["test/cli/log-level.test.ts", "skipped only", false, true],
        ["test/core/canonical-path.test.ts", "skipped only", false, true],
      ]),
    });
    expect(allSkipped.code).toBe(1);
    expect(allSkipped.output).toContain("no executed cases for suite fast");

    const caseless = runRunner(dir, ["--suite", "fast"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
      SHIM_SWEEP_XML: report([["test/cli/log-level.test.ts", "passes"]]),
    });
    expect(caseless.code).toBe(1);
    expect(caseless.output).toContain("short file set");
    expect(caseless.output).toContain("test/core/canonical-path.test.ts");

    const passing = runRunner(dir, ["--suite", "fast"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_SKIP_TESTS_PATH: skip,
      SHIM_EXIT: "0",
      SHIM_SWEEP_XML: report([
        ["test/cli/log-level.test.ts", "passes"],
        ["test/core/canonical-path.test.ts", "passes"],
      ]),
    });
    expect(passing.code).toBe(0);
    expect(passing.output).not.toContain("skipped-only file(s)");
  });

  it("fails a green retry that does not execute a failed case again", () => {
    const dir = makeTmp("suite-report-retry-unresolved-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const flakes = path.join(dir, "flakes.json");
    const result = runRunner(dir, ["test/a.test.ts", "test/b.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_FLAKE_PATH: flakes,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([
        ["test/a.test.ts", "fails", "timeout"],
        ["test/b.test.ts", "also fails", "timeout"],
      ]),
      SHIM_RETRY_EXIT: "0",
      SHIM_RETRY_XML_BY_CALL: JSON.stringify({
        2: report([["test/a.test.ts", "fails"]]),
        3: report([["test/b.test.ts", "also fails", false, true]]),
      }),
    });
    expect(result.code).toBe(1);
    const calls = fs.readFileSync(result.log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("test/a.test.ts");
    expect(calls[1]).toContain("--test-name-pattern=^(?:fails)$");
    expect(calls[1]).not.toContain("test/b.test.ts");
    expect(calls[1]).not.toContain("also fails");
    expect(calls[2]).toContain("test/b.test.ts");
    expect(calls[2]).toContain("--test-name-pattern=^(?:also fails)$");
    expect(calls[2]).not.toContain("test/a.test.ts");
    expect(calls[2]).not.toContain("--test-name-pattern=^(?:fails)$");
    expect(result.output).toContain("unresolved");
    expect(result.output).toContain("test/b.test.ts > also fails");
    expect(fs.existsSync(flakes)).toBe(false);
    const kept = parseJunit(fs.readFileSync(reportPath, "utf8")).cases;
    expect(kept.map((c) => `${c.file}:${c.name}:${c.status}`)).toEqual([
      "test/a.test.ts:fails:fail",
      "test/b.test.ts:also fails:fail",
    ]);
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
  });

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
  });
});

describe("tests gate runner case retries", () => {
  it("recovers a timed-out case on a focused retry while keeping an assertion failure", () => {
    const dir = makeTmp("suite-report-retry-mixed-");
    writeStubExecutable(dir, "bun", SHIM);
    const reportPath = path.join(dir, "junit.xml");
    const flakes = path.join(dir, "flakes.json");
    const result = runRunner(dir, ["test/a.test.ts"], {
      FACTORY_JUNIT_PATH: reportPath,
      FACTORY_FLAKE_PATH: flakes,
      SHIM_SWEEP_EXIT: "1",
      SHIM_SWEEP_XML: report([
        ["test/a.test.ts", "times out", "timeout"],
        ["test/a.test.ts", "asserts", true],
        ["test/a.test.ts", "passes"],
      ]),
      SHIM_RETRY_EXIT: "0",
      SHIM_RETRY_XML: report([["test/a.test.ts", "times out"]]),
    });
    expect(result.code).toBe(1);
    const calls = fs.readFileSync(result.log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--test-name-pattern=^(?:times out)$");
    expect(calls[1]).toContain("test/a.test.ts");
    expect(calls[1]).not.toContain("asserts");
    const xml = fs.readFileSync(reportPath, "utf8");
    const cases = parseJunit(xml)
      .cases.map(
        (c) =>
          `${normalizeReportFile(c.file ?? "", dir)}:${c.name}:${c.status}`,
      )
      .sort();
    expect(cases).toEqual([
      "test/a.test.ts:asserts:fail",
      "test/a.test.ts:passes:pass",
      "test/a.test.ts:times out:pass",
    ]);
    expect(xml).toContain('tests="3"');
    expect(xml).toContain('failures="1"');
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      file: "test/a.test.ts",
      test: "times out",
    });
  });
});
