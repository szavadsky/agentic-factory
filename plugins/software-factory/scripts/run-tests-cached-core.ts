/**
 * The pure decisions behind `scripts/run-tests-cached.ts`: the turbo inputs
 * one suite keys on, the cache outcome and worker count parsed from runner
 * output, the suite resolution, and the slot-refusal record. Split out so
 * the tests pin them by direct call instead of a turbo round-trip each.
 */
import type { RunCacheState } from "../src/kernel/run-conditions-types.js";
import type { TestSuite } from "./test-suites.js";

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
  "config/test-quarantine.json",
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

/**
 * The record kind a slot-admission refusal writes (`scripts/run-tests.ts`,
 * admission); anything else is not a refusal record.
 */
export const SLOT_REFUSAL_KIND = "host-test-slot-timeout";

/**
 * Holder lines from a fresh slot-refusal record, or undefined when the text
 * is not a well-formed one: a garbled record must not pass for an admission
 * failure. An empty holder list is well-formed (no holder could be named).
 */
export function slotRefusalHolders(text: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as { kind?: unknown; holders?: unknown };
  if (record.kind !== SLOT_REFUSAL_KIND) return undefined;
  if (
    !Array.isArray(record.holders) ||
    record.holders.some((holder) => typeof holder !== "string")
  ) {
    return undefined;
  }
  return record.holders;
}
