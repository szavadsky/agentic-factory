/**
 * The test-suite manifest, config/test-suites.json: named suites, each with a
 * one-line behaviour description and the exact test files it owns. A test file
 * belongs to exactly one suite; `scripts/check-test-suites.ts` fails on an
 * orphan, a duplicate or a stale entry, and `run-tests.ts --suite <name>` runs
 * one suite's files.
 */
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";

/** The suite that holds the risk-covering tests inside the minimum budget. */
export const FAST_SUITE = "fast";

export interface TestSuite {
  name: string;
  /** One line: the behaviour the suite's tests pin. */
  description: string;
  /** Per-case timeout of the suite's files (test/setup/hang-bound.ts). */
  hangBoundSec: number;
  /** Package-relative, forward-slash paths of the suite's test files. */
  files: string[];
}

/** Reads the manifest of the package at `pkg`. */
export function loadSuites(pkg: string): TestSuite[] {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pkg, "config", "test-suites.json"), "utf8"),
  ) as { suites: TestSuite[] };
  return manifest.suites;
}

/** Every `*.test.ts` under `test/`, package-relative and sorted. */
export function listTestFiles(pkg: string): string[] {
  return walkFiles(path.join(pkg, "test"), (file) => file.endsWith(".test.ts"))
    .map((file) => hostOs().repoPath(path.relative(pkg, file)))
    .sort();
}

/**
 * Manifest violations against the files on disk: a malformed or duplicate
 * suite, an entry naming no file, a file in two suites, a file in none.
 */
export function suiteProblems(
  suites: readonly TestSuite[],
  onDisk: readonly string[],
): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  const owner = new Map<string, string>();
  const exists = new Set(onDisk);
  if (!suites.some((suite) => suite.name === FAST_SUITE)) {
    problems.push(`no suite named "${FAST_SUITE}"`);
  }
  for (const suite of suites) {
    if (names.has(suite.name)) problems.push(`duplicate suite ${suite.name}`);
    names.add(suite.name);
    if (!suite.description.trim() || suite.description.includes("\n")) {
      problems.push(`suite ${suite.name}: description must be one line`);
    }
    for (const file of suite.files) {
      if (!exists.has(file)) {
        problems.push(`suite ${suite.name}: ${file} is not a test file`);
        continue;
      }
      const first = owner.get(file);
      if (first !== undefined) {
        problems.push(`${file}: in suites ${first} and ${suite.name}`);
      } else {
        owner.set(file, suite.name);
      }
    }
  }
  for (const file of onDisk) {
    if (!owner.has(file)) {
      problems.push(`${file}: in no suite; add it to config/test-suites.json`);
    }
  }
  return problems;
}

/** The nearest `.factory/repo.yaml` at or above `from`, or undefined. */
export function findRepoConfig(from: string): string | undefined {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const file = path.join(dir, ".factory", "repo.yaml");
    if (fs.existsSync(file)) return file;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Repo gates running `--suite <name>` whose `describe` differs from that
 * suite's description. Gates without `--suite`, or without a `describe`, are
 * not compared.
 */
export function describeProblems(
  suites: readonly TestSuite[],
  repoYaml: string,
): string[] {
  const gates = (parse(repoYaml) as { gates?: unknown } | null)?.gates;
  if (!Array.isArray(gates)) return [];
  const problems: string[] = [];
  for (const gate of gates as Record<string, unknown>[]) {
    const named = /--suite[ =]([^\s]+)/.exec(String(gate.command ?? ""));
    if (!named || typeof gate.describe !== "string") continue;
    const suite = suites.find((candidate) => candidate.name === named[1]);
    if (suite && suite.description !== gate.describe) {
      problems.push(
        `repo gate ${String(gate.id)}: describe differs from suite ${suite.name} description in config/test-suites.json`,
      );
    }
  }
  return problems;
}

/** `files` without those a skip list disables; entries are repo-relative paths matched as path suffixes. */
export function omitSkipped(
  files: readonly string[],
  skipped: readonly string[],
  pkg: string,
): string[] {
  return files.filter(
    (file) =>
      !skipped.some((test) =>
        hostOs().repoPath(path.resolve(pkg, file)).endsWith(`/${test}`),
      ),
  );
}
