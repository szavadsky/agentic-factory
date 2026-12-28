import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeBunShim } from "../helpers/bun-shim.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

interface Run {
  code: number;
  output: string;
}

function run(
  cwd: string,
  patterns: string[],
  env: Record<string, string> = {},
): Run {
  const result = spawnSync(process.execPath, [RUNNER, ...patterns], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      FACTORY_JUNIT_PATH: undefined,
      FACTORY_FLAKE_PATH: undefined,
      FACTORY_RUN_CONDITIONS_PATH: undefined,
      FACTORY_GATE_CPUS: undefined,
      FACTORY_RUN_WAITS_PATH: undefined,
      FACTORY_RUN_BUDGET: undefined,
      FACTORY_SUITE_TIMEOUT_SEC: undefined,
      FACTORY_GATE_DEADLINE_AT_MS: undefined,
      FACTORY_TIMEOUT_ATTEMPTS: undefined,
      FACTORY_SKIP_TESTS_PATH: undefined,
      FACTORY_SKIP_TESTS_EXCEPT: undefined,
      FACTORY_TEST_SLOT_HELD: "1",
      ...env,
    },
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { code: result.status ?? -1, output: `${stdout}${stderr}` };
}

/**
 * A `bun` stand-in on PATH: it records its argv, answers the sweep timeout
 * and the retry green, and writes the JUnit report each run was asked for.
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

  it("leaves a record naming file, test, wall and load for a timeout-to-green retry", () => {
    withShim((dir) => {
      const flakes = path.join(dir, "out", "flakes.json");
      const result = run(dir, ["fake.test.ts"], flakeEnv(dir, flakes));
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
      const result = run(dir, ["fake.test.ts"], {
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
      const result = run(dir, ["fake.test.ts"], {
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
      const result = run(dir, ["fake.test.ts"], flakeEnv(dir, flakes));
      expect(result.code).toBe(0);
      expect(fs.existsSync(flakes)).toBe(false);
    });
  });
});
