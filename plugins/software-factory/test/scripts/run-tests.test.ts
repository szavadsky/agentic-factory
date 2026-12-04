import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJunit } from "../../src/core/checks/junit.js";
import { writeBunShim } from "../helpers/bun-shim.js";
import {
  killPids,
  readPids,
  waitDead,
  waitForPids,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const WALL = /^tests gate: wall \d+(?:\.\d+)?s \(/m;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  output: string;
}

/**
 * Runner cases set the gate knobs explicitly. Strip inherited values so an
 * ambient environment cannot change what a case observes. The factory gate
 * sets the report variable for the outer runner; a nested runner must not
 * inherit it, or the outer report is overwritten.
 */
function runnerEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const result = { ...process.env };
  delete result.FACTORY_JUNIT_PATH;
  delete result.FACTORY_GATE_CPUS;
  return { ...result, ...env };
}

function run(
  cwd: string,
  patterns: string[],
  env: Record<string, string> = {},
): Run {
  const result = spawnSync(process.execPath, [RUNNER, ...patterns], {
    cwd,
    encoding: "utf8",
    env: runnerEnv(env),
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    code: result.status ?? -1,
    stdout,
    stderr,
    output: `${stdout}${stderr}`,
  };
}

/**
 * Gate capture keeps the last 4000 bytes of stdout+stderr, stdout first, so
 * the wall report only survives to the checks record as the final stderr line;
 * printed to stdout it is truncated away behind bun's report.
 */
function expectCapturedWall(result: Run, checkLastLine = true): void {
  expect(result.stdout).not.toMatch(WALL);
  const tail = result.stderr.slice(-4000);
  expect(tail).toMatch(WALL);
  if (checkLastLine) {
    expect(tail.trimEnd().split("\n").at(-1) ?? "").toMatch(WALL);
  }
}

/**
 * Fixtures live outside the package so discovery does not pick them up; the
 * runner forwards the patterns to `bun test` in this cwd, which runs each file
 * in a parallel worker exactly as the gate does.
 */
let root: string;
function writeFixture(name: string, lines: string[]): void {
  fs.writeFileSync(path.join(root, name), lines.join("\n"));
}

beforeAll(() => {
  root = makeTmp("run-tests-");
  writeFixture("green.test.ts", [
    'import { expect, it } from "bun:test";',
    "",
    'it("passes", () => {',
    "  expect(1).toBe(1);",
    "});",
    "",
  ]);
  writeFixture("red.test.ts", [
    'import { expect, it } from "bun:test";',
    "",
    'it("fails", () => {',
    "  expect(1).toBe(2);",
    "});",
    "",
  ]);
  fs.mkdirSync(path.join(root, "sweep"));
  fs.copyFileSync(
    path.join(root, "green.test.ts"),
    path.join(root, "sweep", "only.test.ts"),
  );
  writeFixture("flaky.test.ts", [
    'import { expect, it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "flaky-once.marker");',
    'it("fails once", () => {',
    "  if (!fs.existsSync(marker)) return;",
    "  fs.rmSync(marker);",
    "  expect(1).toBe(2);",
    "});",
    "",
  ]);
  writeFixture("skip-probe.test.ts", [
    'import{expect,it}from"bun:test";it("p",()=>{',
    "expect(process.env.FACTORY_SKIP_TESTS_PATH).toBeUndefined();expect(process.env.FACTORY_SKIP_TESTS_EXCEPT).toBeUndefined();});",
  ]);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("tests gate runner", () => {
  it("exits zero and prints the wall time when every worker is green", () => {
    const green = run(root, ["green.test.ts"]);
    expect(green.code).toBe(0);
    expect(green.output).toContain("1 pass");
    expectCapturedWall(green, true);
  });

  it("fails the gate and names the file when one worker is red", () => {
    const red = run(root, ["green.test.ts", "red.test.ts"]);
    expect(red.code).not.toBe(0);
    expect(red.output).toContain("red.test.ts:");
    expect(red.output).toContain("(fail) fails");
    expect(red.output).not.toContain("(fail) passes");
    expect(red.output).toContain("1 pass");
    expect(red.output).toContain("1 fail");
    expectCapturedWall(red, false);
    expect(red.stderr).toContain("red.test.ts > fails");
  });

  it("writes the report at the gate's declared path for the kernel to read", () => {
    const report = path.join(root, "declared-junit.xml");
    const red = run(root, ["green.test.ts", "red.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    try {
      expect(red.code).not.toBe(0);
      const xml = fs.readFileSync(report, "utf8");
      expect(xml).toContain('name="fails"');
      expect(xml).toContain("<failure");
    } finally {
      fs.rmSync(report, { force: true });
    }
  });

  it("rewrites the report on the one retry so a flake no longer reads red", () => {
    fs.writeFileSync(path.join(root, "flaky-once.marker"), "once\n");
    const report = path.join(root, "flaky-junit.xml");
    const flaky = run(root, ["flaky.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    try {
      expect(flaky.code).toBe(0);
      // The first run's report was red; the retry passed and replaced it, so a
      // kernel reading the declared path sees the gate's final colour.
      expect(fs.readFileSync(report, "utf8")).not.toContain("<failure");
    } finally {
      fs.rmSync(report, { force: true });
    }
  });

  it("merges the retry's cases into the sweep report", () => {
    fs.writeFileSync(path.join(root, "flaky-once.marker"), "once\n");
    const report = path.join(root, "merged-junit.xml");
    const merged = run(root, ["green.test.ts", "flaky.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    try {
      expect(merged.code).toBe(0);
      expect(merged.output).toContain("re-running 1 failed file(s) once");
      const xml = fs.readFileSync(report, "utf8");
      expect(xml).toContain('file="green.test.ts"');
      expect(xml).toContain('name="passes"');
      expect(xml).toContain('file="flaky.test.ts"');
      expect(xml.match(/name="fails once"/g) ?? []).toHaveLength(1);
      expect(xml).not.toContain("<failure");
      expect(xml).toContain('tests="2"');
      expect(xml).toContain('failures="0"');
    } finally {
      fs.rmSync(report, { force: true });
    }
  });

  it("takes a still-red file's cases from the retry and keeps the sweep's green tests", () => {
    fs.writeFileSync(path.join(root, "flaky-once.marker"), "once\n");
    const report = path.join(root, "still-red-junit.xml");
    const flakes = path.join(root, "still-red.flakes.json");
    const stillRed = run(
      root,
      ["green.test.ts", "red.test.ts", "flaky.test.ts"],
      {
        FACTORY_JUNIT_PATH: report,
        FACTORY_FLAKE_PATH: flakes,
      },
    );
    try {
      expect(stillRed.code).not.toBe(0);
      const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        file: "flaky.test.ts",
        test: "fails once",
      });
      expect(stillRed.output).toContain("re-running 2 failed file(s) once");
      const xml = fs.readFileSync(report, "utf8");
      const cases = parseJunit(xml)
        .cases.map((entry) => `${entry.file}:${entry.name}:${entry.status}`)
        .sort();
      expect(cases).toEqual([
        "flaky.test.ts:fails once:pass",
        "green.test.ts:passes:pass",
        "red.test.ts:fails:fail",
      ]);
      expect(xml).toContain('failures="1"');
    } finally {
      fs.rmSync(report, { force: true });
      fs.rmSync(flakes, { force: true });
    }
  });

  it("runs a test file that no pattern names when the gate sweeps", () => {
    const sweep = run(path.join(root, "sweep"), []);
    expect(sweep.code).toBe(0);
    expect(sweep.output).toContain("1 pass");
    expect(sweep.output).toContain("only.test.ts");
    expectCapturedWall(sweep, true);
  });

  it("strips the skip env for the test process", () => {
    const skipFile = path.join(root, "s.skip");
    fs.writeFileSync(skipFile, "[]");
    try {
      const result = run(root, ["skip-probe.test.ts"], {
        FACTORY_SKIP_TESTS_PATH: skipFile,
        FACTORY_SKIP_TESTS_EXCEPT: "r",
      });
      expect(result.code).toBe(0);
      expect(result.output).toContain("1 pass");
    } finally {
      fs.rmSync(skipFile, { force: true });
    }
  });
});

/**
 * A `bun` stand-in on PATH: it records its argv, answers the sweep red and the
 * retry green, and writes the JUnit report each run was asked for.
 */
describe("tests gate flake record", () => {
  const withShim = (body: (dir: string) => void): void => {
    const dir = makeTmp("run-tests-flake-");
    try {
      writeBunShim(dir);
      body(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const flakeEnv = (dir: string, flakes: string): Record<string, string> => ({
    PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    SHIM_LOG: path.join(dir, "calls.log"),
    FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
    FACTORY_FLAKE_PATH: flakes,
  });

  it("leaves a record naming file, test, wall and load for a red-to-green retry", () => {
    withShim((dir) => {
      const flakes = path.join(dir, "out", "flakes.json");
      const result = run(root, ["fake.test.ts"], flakeEnv(dir, flakes));
      expect(result.code).toBe(0);
      const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ file: "fake.test.ts", test: "fails" });
      expect(records[0].wall).toBeGreaterThanOrEqual(0);
      expect(records[0].load).toBeGreaterThanOrEqual(0);
    });
  });

  it("writes no record when the retry stays red", () => {
    withShim((dir) => {
      const flakes = path.join(dir, "flakes.json");
      const result = run(root, ["fake.test.ts"], {
        ...flakeEnv(dir, flakes),
        SHIM_RETRY_RED: "1",
      });
      expect(result.code).toBe(1);
      expect(fs.existsSync(flakes)).toBe(false);
    });
  });

  it("writes no record when the sweep crashes without a JUnit report", () => {
    withShim((dir) => {
      const flakes = path.join(dir, "flakes.json");
      const result = run(root, ["fake.test.ts"], {
        ...flakeEnv(dir, flakes),
        SHIM_CRASH: "1",
      });
      expect(result.code).toBe(1);
      expect(fs.existsSync(flakes)).toBe(false);
    });
  });

  it("clears a stale record before a run that finds no flake", () => {
    withShim((dir) => {
      const flakes = path.join(dir, "flakes.json");
      fs.writeFileSync(flakes, '[{"file":"old.test.ts","test":"old"}]');
      // No sweep red: the shim's first call is already counted.
      fs.writeFileSync(path.join(dir, "calls.log"), "seed\n");
      const result = run(root, ["fake.test.ts"], flakeEnv(dir, flakes));
      expect(result.code).toBe(0);
      expect(fs.existsSync(flakes)).toBe(false);
    });
  });
});

describe("tests gate worker share", () => {
  const cores = os.cpus().length;
  const shimEnv = (
    dir: string,
    log: string,
    cpus?: string,
  ): Record<string, string> => {
    const env: Record<string, string> = {
      PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
      SHIM_LOG: log,
      FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
      // One slot: each run's share is every core, as before pooling.
      FACTORY_TEST_SLOTS: "1",
    };
    if (cpus !== undefined) env.FACTORY_GATE_CPUS = cpus;
    return env;
  };

  it("spawns the sweep and the retry with the exported worker count, capped at 12", () => {
    const dir = makeTmp("run-tests-shim-");
    try {
      writeBunShim(dir);

      const exported = path.join(dir, "exported.log");
      const shared = run(root, ["fake.test.ts"], shimEnv(dir, exported, "3"));
      expect(shared.code).toBe(0);
      expect(shared.output).toContain("re-running 1 failed file(s) once");
      const calls = fs.readFileSync(exported, "utf8").trim().split("\n");
      expect(calls).toHaveLength(2);
      for (const call of calls)
        expect(call).toContain(`--parallel=${Math.min(3, cores)}`);

      const capped = path.join(dir, "capped.log");
      const cappedRun = run(root, ["fake.test.ts"], shimEnv(dir, capped, "99"));
      expect(cappedRun.code).toBe(0);
      const cappedCalls = fs.readFileSync(capped, "utf8").trim().split("\n");
      expect(cappedCalls).toHaveLength(2);
      for (const call of cappedCalls)
        expect(call).toContain(`--parallel=${Math.min(12, cores)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sweeps without forwarding a file and uses the exported worker count", () => {
    const dir = makeTmp("run-tests-shim-");
    try {
      writeBunShim(dir);
      const log = path.join(dir, "sweep.log");
      const swept = run(root, [], shimEnv(dir, log, "5"));
      expect(swept.code).toBe(0);
      expect(swept.output).toContain("re-running 1 failed file(s) once");
      const calls = fs.readFileSync(log, "utf8").trim().split("\n");
      expect(calls).toHaveLength(2);
      expect(calls[0]).not.toContain(".test.ts");
      for (const call of calls)
        expect(call).toContain(`--parallel=${Math.min(5, cores)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the CPU-bound worker share for missing or invalid exports", () => {
    const dir = makeTmp("run-tests-shim-");
    const parallel = Math.min(12, os.cpus().length);
    try {
      writeBunShim(dir);
      for (const [index, cpus] of [undefined, "0", "abc"].entries()) {
        const log = path.join(dir, `fallback-${index}.log`);
        const result = run(root, [], shimEnv(dir, log, cpus));
        expect(result.code).toBe(0);
        expect(result.output).toContain("re-running 1 failed file(s) once");
        const calls = fs.readFileSync(log, "utf8").trim().split("\n");
        expect(calls).toHaveLength(2);
        for (const call of calls) {
          expect(call).toContain(`--parallel=${parallel}`);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The bun processes the runner spawns are their own group leaders; the shim
 * can leave a worker behind that outlives its bun parent and ignores signals.
 */
describe("tests gate process tree", () => {
  const processEnv = (dir: string): Record<string, string> => ({
    PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    SHIM_LOG: path.join(dir, "calls.log"),
    FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
  });

  it("kills the sweep's and the retry's lingering workers before returning", async () => {
    const dir = makeTmp("run-tests-linger-");
    const pidsFile = path.join(dir, "lingering.pids");
    try {
      writeBunShim(dir);
      const result = run(dir, ["fake.test.ts"], {
        ...processEnv(dir),
        SHIM_LINGER: pidsFile,
      });
      // The shim answers the sweep red and the retry green, so there is one
      // reparented worker from each run to kill before the runner returns.
      expect(result.code).toBe(0);
      expect(result.output).toContain("re-running 1 failed file(s) once");
      const pids = readPids(pidsFile);
      expect(pids).toHaveLength(2);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(readPids(pidsFile));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("kills the sweep's subtree on SIGTERM and reports the child's signal", async () => {
    const dir = makeTmp("run-tests-abort-");
    const pidsFile = path.join(dir, "lingering.pids");
    try {
      writeBunShim(dir);
      const runner = spawn(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        env: runnerEnv({
          ...processEnv(dir),
          SHIM_LINGER: pidsFile,
          SHIM_HOLD: "1",
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        let stderr = "";
        runner.stdout.resume();
        runner.stderr.setEncoding("utf8");
        runner.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        const pids = await waitForPids(pidsFile);
        runner.kill("SIGTERM");
        const code = await new Promise<number | null>((resolve) => {
          runner.on("close", (exitCode) => resolve(exitCode));
        });
        expect(code).toBe(1);
        expect(stderr).toContain("fake.test.ts: worker exit SIGTERM");
        // The cancelled sweep must not start the retry.
        const calls = fs
          .readFileSync(path.join(dir, "calls.log"), "utf8")
          .trim()
          .split("\n");
        expect(calls).toHaveLength(1);
        expect(await waitDead(pids)).toEqual([]);
      } finally {
        if (runner.exitCode === null && runner.signalCode === null) {
          runner.kill("SIGKILL");
        }
        killPids(readPids(pidsFile));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
