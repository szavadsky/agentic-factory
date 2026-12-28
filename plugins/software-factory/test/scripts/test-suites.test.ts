import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { suiteProblems, type TestSuite } from "../../src/core/test-suites.js";
import { makeTmp } from "../helpers/tmp.js";

const PKG = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PKG, "scripts/run-tests.ts");

function suite(name: string, files: string[]): TestSuite {
  return { name, description: `${name} behaviour`, hangBoundSec: 60, files };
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

  it("exits 1 naming a suite whose hang bound is missing or not a positive whole number", () => {
    const dir = makeTmp("check-suites-");
    fs.mkdirSync(path.join(dir, "config"));
    fs.mkdirSync(path.join(dir, "test"));
    const names = ["fast", "zero", "fraction"];
    for (const name of names)
      fs.writeFileSync(path.join(dir, `test/${name}.test.ts`), "");
    const bounds = [undefined, 0, 1.5];
    fs.writeFileSync(
      path.join(dir, "config/test-suites.json"),
      JSON.stringify({
        suites: names.map((name, index) => ({
          ...suite(name, [`test/${name}.test.ts`]),
          hangBoundSec: bounds[index],
        })),
      }),
    );
    const result = spawnSync(
      process.execPath,
      [path.join(PKG, "scripts/check-test-suites.ts"), dir],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    for (const name of names)
      expect(result.stderr).toContain(`suite ${name}: hangBoundSec`);
  });
});

describe("check-test-suites.ts repo describe", () => {
  const runWith = (describeText: string) => {
    const root = makeTmp("check-describe-");
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "test"));
    fs.mkdirSync(path.join(root, ".factory"));
    fs.writeFileSync(path.join(pkg, "test/a.test.ts"), "");
    fs.writeFileSync(
      path.join(pkg, "config/test-suites.json"),
      JSON.stringify({ suites: [suite("fast", ["test/a.test.ts"])] }),
    );
    fs.writeFileSync(
      path.join(pkg, "config/test-quarantine.json"),
      JSON.stringify({ windows: [], linux: [], darwin: [] }),
    );
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      [
        "gates:",
        "  - id: other",
        "    describe: unrelated",
        "    command: echo hi",
        "  - id: fast",
        `    describe: ${JSON.stringify(describeText)}`,
        "    command: bun run-tests.ts --suite fast",
      ].join("\n"),
    );
    return spawnSync(
      process.execPath,
      [path.join(PKG, "scripts/check-test-suites.ts"), pkg],
      { encoding: "utf8" },
    );
  };

  it("fails on a gate describe that differs from the suite", () => {
    const result = runWith("stale words");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("repo gate fast: describe differs");
    expect(result.stderr).not.toContain("other");
  });

  it("passes on a matching describe", () => {
    expect(runWith(suite("fast", []).description).status).toBe(0);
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
