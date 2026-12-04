#!/usr/bin/env bun
/**
 * `bun scripts/run-tests-cached.ts --suite <name>`: the uncached runner,
 * `scripts/run-tests.ts --suite <name>`, behind Turborepo. The task's inputs
 * are the suite's cache key — its import closure (suite files plus everything
 * they and the test command import, via scripts/suite-closure.ts), `bin/**` and the shared config below — so an unchanged suite replays
 * the stored result on any worktree; turbo never caches a failed run. The
 * JUnit report and the runner's conditions sidecar are turbo outputs, restored
 * on a hit; this wrapper copies both to their declared paths on hit and miss,
 * and fails a report that covers fewer files than the suite manifest.
 *
 * Cache dir: TURBO_CACHE_DIR, default ~/.cache/factory/turbo.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseJunit } from "../src/core/checks/junit.js";
import { errorMessage } from "../src/core/text.js";
import { skippedTestFiles } from "../src/kernel/cicd-skip.js";
import { parseGateRunConditions } from "../src/kernel/run-conditions.js";
import type {
  GateRunConditions,
  RunCacheState,
} from "../src/kernel/run-conditions-types.js";
import {
  listTestFiles,
  loadSuites,
  omitSkipped,
  suiteProblems,
} from "./test-suites.js";
import { cachedSuiteClosure } from "./suite-closure.js";
import { cacheDir, purgeStaleEntries } from "./turbo-cache.js";

const packageDir = path.resolve(import.meta.dir, "..");
const WORK_DIR = ".cache/suite";

/** Files and trees every suite's result depends on. */
const SHARED_INPUTS = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "README.md",
  // The closure walker shapes every suite's input list; a walker edit must miss every suite.
  "scripts/suite-closure.ts",
  // Non-code assets under test/ (fixtures, snapshots) are read at runtime, never imported; imported *.ts helpers rejoin below via the suite's import closure.
  "test/**",
  "!test/**/*.ts",
  // Read at runtime by src (templates, schemas, config), never imported.
  "prompts/**",
  "schemas/**",
  "config/**",
  "skills/**",
  "vendor/**",
  "docs/**",
];

/** Turbo state that must never feed a hash: it is rewritten by every run. */
const NEVER_INPUTS = ["!.turbo/**", "!.suite-junit/**"];

function fail(message: string): never {
  console.error(`tests cache: ${message}`);
  process.exit(1);
}

/** Distinct test files one JUnit report names. */
function reportedFileCount(xml: string): number {
  const files = new Set<string>();
  for (const test of parseJunit(xml).cases) {
    if (test.file) files.add(test.file);
  }
  return files.size;
}

/** The cache outcome turbo prints for this run. */
function cacheState(output: string): RunCacheState {
  if (/cache hit, replaying logs/.test(output)) return "hit";
  if (/cache miss, executing/.test(output)) return "miss";
  return "unknown";
}

/** Parallel workers the replayed runner line names, when the sidecar is absent. */
function reportedWorkers(output: string): number | null {
  const match = /--parallel=(\d+)/.exec(output);
  return match ? Number(match[1]) : null;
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

// The skip list's content, not its path, keys the cache: a changed skip set
// must miss, and the suite's expected file count excludes what it disables.
const skipped = skippedTestFiles(process.env);
const skipKey = JSON.stringify([...skipped].sort());
const expectedFiles = omitSkipped(
  suite.files.map((file) => `./${file}`),
  skipped,
  packageDir,
).length;

const closurePath = path.join(
  packageDir,
  WORK_DIR,
  `${suiteName}.closure.json`,
);
const inputs = [
  ...SHARED_INPUTS,
  ...cachedSuiteClosure(packageDir, closurePath, [
    ...suite.files,
    "scripts/run-tests.ts",
  ]),
  "bin/**",
  ...NEVER_INPUTS,
];

const workDir = path.join(packageDir, WORK_DIR);
fs.mkdirSync(workDir, { recursive: true });
const config = path.join(workDir, `${suiteName}.turbo.json`);
const junitRel = `${WORK_DIR}/${suiteName}.xml`;
const junit = path.join(packageDir, junitRel);
const conditionsRel = `${WORK_DIR}/${suiteName}.conditions.json`;
const conditions = path.join(packageDir, conditionsRel);
const taskConfig = {
  $schema: "https://turborepo.com/schema.json",
  tasks: {
    suite: {
      inputs,
      outputs: [junitRel, conditionsRel],
      env: ["FACTORY_SUITE", "FACTORY_SKIP_KEY"],
    },
  },
};
fs.writeFileSync(config, JSON.stringify(taskConfig, null, 2));
// A report from an earlier run must not pass for this one's.
fs.rmSync(junit, { force: true });
fs.rmSync(conditions, { force: true });

const cache = cacheDir();
fs.mkdirSync(cache, { recursive: true });
purgeStaleEntries(cache);

const declaredJunit = process.env.FACTORY_JUNIT_PATH;
const declaredConditions = process.env.FACTORY_RUN_CONDITIONS_PATH;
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
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      FACTORY_SUITE: suiteName,
      FACTORY_SKIP_KEY: skipKey,
      FACTORY_JUNIT_PATH: junit,
      FACTORY_RUN_CONDITIONS_PATH: conditions,
      TURBO_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
  },
);
if (run.stdout) process.stdout.write(run.stdout);
if (run.stderr) process.stderr.write(run.stderr);
if (run.error) fail(`cannot run turbo: ${run.error.message}`);

const cacheOutcome = cacheState(`${run.stdout ?? ""}${run.stderr ?? ""}`);

if (declaredJunit && fs.existsSync(junit)) {
  const target = path.resolve(declaredJunit);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(junit, target);
}
if (declaredConditions) {
  let workers = reportedWorkers(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  if (fs.existsSync(conditions)) {
    try {
      const recorded = parseGateRunConditions(
        fs.readFileSync(conditions, "utf8"),
      );
      workers = recorded.workers;
    } catch (error) {
      fail(`run conditions unreadable: ${errorMessage(error)}`);
    }
  }
  const target = path.resolve(declaredConditions);
  const recorded: GateRunConditions = {
    cache: cacheOutcome,
    workers,
    suite: suiteName,
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(recorded)}\n`);
}

if (fs.existsSync(junit)) {
  let files: number | undefined;
  try {
    files = reportedFileCount(fs.readFileSync(junit, "utf8"));
  } catch (error) {
    console.error(
      `tests gate: cannot read ${junitRel}: ${errorMessage(error)}`,
    );
  }
  if (files !== undefined && files !== expectedFiles) {
    console.error(
      `tests gate: short file set: ${files} of ${expectedFiles} files for suite ${suiteName} in ${junitRel}`,
    );
    process.exit(1);
  }
}
process.exit(run.status ?? 1);
