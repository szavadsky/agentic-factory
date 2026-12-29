/**
 * The pure decisions behind `scripts/run-tests-cached.ts`: the turbo inputs
 * one suite keys on, the cache outcome and worker count parsed from runner
 * output, the suite resolution, and the gate-refusal and settlement
 * records. Split out so the tests pin them by direct call instead of a
 * turbo round-trip each.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import type { RunCacheState } from "../src/kernel/run-conditions-types.js";
import type { TestSuite } from "../src/core/test-suites.js";
import { TESTS_GATE_REFUSAL_KIND } from "./gate-lease-env.js";

export { TESTS_GATE_REFUSAL_KIND };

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

/**
 * Files and directory trees above the package that a test reads. Turbo
 * silently drops an input above its root, which is this package, so these
 * key the cache by content (`treeInputsKey`) instead of through `suiteInputs`.
 * The lint gate fails on a direct `treeFile` path or a tracked `.sh` file
 * it does not cover (`tree-inputs-lint.ts`).
 */
export const TREE_INPUTS: readonly string[] = [
  ".gitignore",
  ".github/workflows/ci.yml",
  "bootstrap",
  "plugins/self-improve",
];

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * The digest of every tree input's content. A directory contributes each file
 * under it by relative path, so any checkout of one tree yields one key.
 */
export function treeInputsKey(
  resolve: (rel: string) => string | undefined,
): string {
  const contents = TREE_INPUTS.map((rel) => {
    const input = resolve(rel);
    if (input === undefined) return null;
    if (!fs.statSync(input).isDirectory()) return sha256File(input);
    return walkFiles(input, () => true).map((file) => [
      hostOs().repoPath(path.relative(input, file)),
      sha256File(file),
    ]);
  });
  return createHash("sha256").update(JSON.stringify(contents)).digest("hex");
}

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

/** The per-suite turbo config JSON written for `run-tests-cached.ts`. */
export function suiteTaskConfig(
  workDir: string,
  suiteName: string,
  suiteFiles: readonly string[],
): {
  $schema: string;
  tasks: {
    suite: { inputs: string[]; outputs: string[]; env: string[] };
  };
} {
  return {
    $schema: "https://turborepo.com/schema.json",
    tasks: {
      suite: {
        inputs: [
          ...suiteInputs(suiteFiles),
          `${workDir}/${suiteName}.turbo.json`,
        ],
        outputs: [
          `${workDir}/${suiteName}.xml`,
          `${workDir}/${suiteName}.conditions.json`,
        ],
        env: ["FACTORY_SUITE", "FACTORY_SKIP_KEY", "FACTORY_TREE_KEY"],
      },
    },
  };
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

/** The parsed fields of a fresh tests-gate lease refusal record. */
export type GateRefusalRecord = {
  holders: string[];
  detail?: string;
  token?: string;
};

/**
 * The fields from a fresh tests-gate lease refusal record, or undefined when
 * the text is not a well-formed one: a garbled record must not pass for an
 * admission failure. An empty holder list is well-formed (no holder could be
 * named), and `detail` carries an optional diagnostic string.
 */
export function gateRefusalRecord(text: string): GateRefusalRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as {
    kind?: unknown;
    holders?: unknown;
    detail?: unknown;
    token?: unknown;
  };
  if (record.kind !== TESTS_GATE_REFUSAL_KIND) return undefined;
  if (
    !Array.isArray(record.holders) ||
    record.holders.some((holder) => typeof holder !== "string")
  ) {
    return undefined;
  }
  if (record.detail !== undefined && typeof record.detail !== "string") {
    return undefined;
  }
  return {
    holders: record.holders,
    ...(record.detail === undefined ? {} : { detail: record.detail }),
    ...(typeof record.token === "string" ? { token: record.token } : {}),
  };
}

/**
 * Holder lines from a fresh tests-gate lease refusal record, or undefined when
 * the text is not a well-formed one: a garbled record must not pass for an
 * admission failure. An empty holder list is well-formed (no holder could be
 * named).
 */
export function gateRefusalHolders(text: string): string[] | undefined {
  return gateRefusalRecord(text)?.holders;
}

/** The record kind a sweep-settlement failure writes when it is unresolved. */
export const SETTLEMENT_FAILURE_KIND = "sweep-settlement-unresolved";

/**
 * The failure message from a settlement record for this invocation, or
 * undefined when the text is not a well-formed one for it: only a record
 * naming this invocation's (non-empty) token and carrying a non-empty
 * message may fail the run.
 */
export function settlementFailureMessage(
  text: string,
  token: string,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  if (!token) return undefined;
  const record = parsed as {
    kind?: unknown;
    token?: unknown;
    message?: unknown;
  };
  if (record.kind !== SETTLEMENT_FAILURE_KIND) return undefined;
  if (record.token !== token) return undefined;
  if (typeof record.message !== "string" || record.message.length === 0) {
    return undefined;
  }
  return record.message;
}

/**
 * The sweep-plus-retry budget the cached launcher exports to the inner
 * runner for a gate deadline at `nowMs`: the remaining seconds until the
 * deadline, capped by a tighter positive `FACTORY_SUITE_TIMEOUT_SEC` when
 * one is set. Undefined when the deadline is absent or unusable, so the
 * caller leaves the environment untouched and the runner's computed limit
 * applies. An already-passed deadline stays less than or equal to zero.
 */
export function suiteTimeoutSecFromGateDeadline(
  gateDeadlineAtMs: string | undefined,
  suiteTimeoutSec: string | undefined,
  nowMs: number,
): number | undefined {
  const positive = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  const deadline = positive(gateDeadlineAtMs);
  if (deadline === undefined) return undefined;
  const remainingSec = (deadline - nowMs) / 1000;
  const tighter = positive(suiteTimeoutSec);
  return tighter === undefined ? remainingSec : Math.min(remainingSec, tighter);
}
