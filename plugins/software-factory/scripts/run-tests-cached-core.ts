/**
 * The pure decisions behind `scripts/run-tests-cached.ts`: the turbo inputs
 * one suite keys on, the cache outcome and worker count parsed from runner
 * output, and the suite resolution and report checks the wrapper applies
 * around its turbo run. Split out so the tests pin them by direct call
 * instead of a turbo round-trip each.
 */
import { parseJunit } from "../src/core/checks/junit.js";
import type { RunCacheState } from "../src/kernel/run-conditions-types.js";
import { omitSkipped, type TestSuite } from "./test-suites.js";

/** Files and trees every suite's result depends on. */
const SHARED_INPUTS = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "README.md",
  // Non-code assets under test/ (fixtures, snapshots) are read at runtime.
  "test/**",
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

/**
 * Every input one suite's hash covers: the shared package inputs, the
 * suite's own test files, and the conservative source trees, so editing any
 * of them — imported or not — misses every suite.
 */
export function suiteInputs(suiteFiles: readonly string[]): string[] {
  return [
    ...SHARED_INPUTS,
    ...suiteFiles,
    "src/**",
    "scripts/**",
    "bin/**",
    "test/**/*.ts",
    ...NEVER_INPUTS,
  ];
}

/** The cache outcome turbo prints for this run. */
export function cacheState(output: string): RunCacheState {
  if (/cache hit, replaying logs/.test(output)) return "hit";
  if (/cache miss, executing/.test(output)) return "miss";
  return "unknown";
}

/** Parallel workers the replayed runner line names, when the sidecar is absent. */
export function reportedWorkers(output: string): number | null {
  const match = /--parallel=(\d+)/.exec(output);
  return match ? Number(match[1]) : null;
}

/** Distinct test files one JUnit report names. */
export function reportedFileCount(xml: string): number {
  const files = new Set<string>();
  for (const test of parseJunit(xml).cases) {
    if (test.file) files.add(test.file);
  }
  return files.size;
}

/** Suite files the report must name: the manifest minus the skipped ones. */
export function expectedFileCount(
  suiteFiles: readonly string[],
  skipped: readonly string[],
  pkg: string,
): number {
  return omitSkipped(
    suiteFiles.map((file) => `./${file}`),
    skipped,
    pkg,
  ).length;
}

export type ResolvedSuite = { suite: TestSuite } | { error: string };

/** The named suite, or the reason it cannot run. */
export function resolveSuite(
  suites: readonly TestSuite[],
  name: string,
): ResolvedSuite {
  const suite = suites.find((candidate) => candidate.name === name);
  return suite
    ? { suite }
    : {
        error: `unknown suite ${name}; known: ${suites.map((s) => s.name).join(", ")}`,
      };
}

/** The report check's verdict: a short report fails, a matching one passes. */
export function shortFileSetMessage(
  files: number,
  expected: number,
  suiteName: string,
  junitRel: string,
): string | undefined {
  return files === expected
    ? undefined
    : `tests gate: short file set: ${files} of ${expected} files for suite ${suiteName} in ${junitRel}`;
}
