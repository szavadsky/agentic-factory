import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  listTestFiles,
  loadSuites,
  suiteProblems,
  type TestSuite,
} from "../../scripts/test-suites.js";
import { makeTmp } from "../helpers/tmp.js";

const PKG = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PKG, "scripts/run-tests.ts");

function suite(name: string, files: string[]): TestSuite {
  return { name, description: `${name} behaviour`, files };
}

describe("suiteProblems", () => {
  const onDisk = ["test/a.test.ts", "test/b.test.ts"];

  it("accepts an exact partition", () => {
    const suites = [
      suite("fast", ["test/a.test.ts"]),
      suite("slow", ["test/b.test.ts"]),
    ];
    expect(suiteProblems(suites, onDisk)).toEqual([]);
  });

  it("names an orphan file", () => {
    const problems = suiteProblems([suite("fast", ["test/a.test.ts"])], onDisk);
    expect(problems).toEqual([
      "test/b.test.ts: in no suite; add it to config/test-suites.json",
    ]);
  });

  it("names a file claimed by two suites", () => {
    const suites = [
      suite("fast", ["test/a.test.ts", "test/b.test.ts"]),
      suite("slow", ["test/b.test.ts"]),
    ];
    expect(suiteProblems(suites, onDisk)).toEqual([
      "test/b.test.ts: in suites fast and slow",
    ]);
  });

  it("names an entry whose file was deleted", () => {
    const suites = [
      suite("fast", ["test/a.test.ts", "test/b.test.ts", "test/gone.test.ts"]),
    ];
    expect(suiteProblems(suites, onDisk)).toEqual([
      "suite fast: test/gone.test.ts is not a test file",
    ]);
  });

  it("requires the fast suite and one-line descriptions", () => {
    const suites = [
      { ...suite("slow", onDisk), description: "two\nlines" },
      suite("slow", []),
    ];
    expect(suiteProblems(suites, onDisk)).toEqual([
      'no suite named "fast"',
      "suite slow: description must be one line",
      "duplicate suite slow",
    ]);
  });
});

describe("config/test-suites.json", () => {
  it("partitions every test file on disk", () => {
    expect(suiteProblems(loadSuites(PKG), listTestFiles(PKG))).toEqual([]);
  });
});

describe("check-test-suites.ts", () => {
  it("exits 1 naming an orphan test file", () => {
    const dir = makeTmp("check-suites-");
    fs.mkdirSync(path.join(dir, "config"));
    fs.mkdirSync(path.join(dir, "test"));
    fs.writeFileSync(path.join(dir, "test/a.test.ts"), "");
    fs.writeFileSync(path.join(dir, "test/b.test.ts"), "");
    fs.writeFileSync(
      path.join(dir, "config/test-suites.json"),
      JSON.stringify({ suites: [suite("fast", ["test/a.test.ts"])] }),
    );
    const result = spawnSync(
      process.execPath,
      [path.join(PKG, "scripts/check-test-suites.ts"), dir],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("test/b.test.ts: in no suite");
  });
});

describe("run-tests.ts --suite", () => {
  it("rejects an unknown suite before running any test", () => {
    const result = spawnSync(process.execPath, [RUNNER, "--suite", "nope"], {
      cwd: PKG,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown suite nope; known: fast,");
    expect(result.stdout).not.toContain("bun test v");
  });

  it("rejects --suite without a name", () => {
    const result = spawnSync(process.execPath, [RUNNER, "--suite"], {
      cwd: PKG,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--suite needs a name");
  });
});
