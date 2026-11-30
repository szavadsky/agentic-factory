#!/usr/bin/env bun
/**
 * `bun scripts/run-tests-cached.ts --suite <name>`: the uncached runner,
 * `scripts/run-tests.ts --suite <name>`, behind Turborepo. The task's inputs
 * are the suite's cache key (scripts/suite-inputs.ts), so an unchanged
 * closure replays the stored result on any worktree; turbo never caches a
 * failed run. The JUnit report is a turbo output, restored on a hit, and this
 * wrapper copies it to FACTORY_JUNIT_PATH on hit and miss.
 *
 * Cache dir: TURBO_CACHE_DIR, default ~/.cache/factory/turbo.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { suiteInputs } from "./suite-inputs.js";
import { listTestFiles, loadSuites, suiteProblems } from "./test-suites.js";
import { cacheDir, purgeStaleEntries } from "./turbo-cache.js";

const packageDir = path.resolve(import.meta.dir, "..");
const WORK_DIR = ".cache/suite";

function fail(message: string): never {
  console.error(`tests cache: ${message}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv.length !== 2 || argv[0] !== "--suite" || argv[1]?.startsWith("--")) {
  fail("usage: run-tests-cached.ts --suite <name>");
}
const suiteName = argv[1] as string;

const suites = loadSuites(packageDir);
const problems = suiteProblems(suites, listTestFiles(packageDir));
if (problems.length > 0) fail(problems.join("\n"));
const suite = suites.find((candidate) => candidate.name === suiteName);
if (suite === undefined) {
  fail(
    `unknown suite ${suiteName}; known: ${suites.map((s) => s.name).join(", ")}`,
  );
}
const turbo = path.join(packageDir, "node_modules", ".bin", "turbo");
if (!fs.existsSync(turbo)) fail("turbo is not installed; run bun install");

const { inputs, wide } = suiteInputs(packageDir, suite);
if (wide)
  console.error(`tests cache: suite ${suiteName} takes src/** as input`);

const workDir = path.join(packageDir, WORK_DIR);
fs.mkdirSync(workDir, { recursive: true });
const config = path.join(workDir, `${suiteName}.turbo.json`);
const junitRel = `${WORK_DIR}/${suiteName}.xml`;
const junit = path.join(packageDir, junitRel);
const taskConfig = {
  $schema: "https://turborepo.com/schema.json",
  tasks: {
    suite: { inputs, outputs: [junitRel], env: ["FACTORY_SUITE"] },
  },
};
fs.writeFileSync(config, JSON.stringify(taskConfig, null, 2));
// A report from an earlier run must not pass for this one's.
fs.rmSync(junit, { force: true });

const cache = cacheDir();
fs.mkdirSync(cache, { recursive: true });
purgeStaleEntries(cache);

const declaredJunit = process.env.FACTORY_JUNIT_PATH;
const declaredFlakes = process.env.FACTORY_FLAKE_PATH;
// A hit runs no tests, so it must not inherit the previous run's flake record.
if (declaredFlakes) fs.rmSync(path.resolve(declaredFlakes), { force: true });

const run = spawnSync(
  turbo,
  [
    "run",
    "suite",
    "--root-turbo-json",
    config,
    "--cache-dir",
    cache,
    "--env-mode=loose",
    "--ui=stream",
    "--log-prefix=none",
  ],
  {
    cwd: packageDir,
    stdio: "inherit",
    env: {
      ...process.env,
      FACTORY_SUITE: suiteName,
      FACTORY_JUNIT_PATH: junit,
      TURBO_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
  },
);
if (run.error) fail(`cannot run turbo: ${run.error.message}`);

if (declaredJunit && fs.existsSync(junit)) {
  const target = path.resolve(declaredJunit);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(junit, target);
}
process.exit(run.status ?? 1);
