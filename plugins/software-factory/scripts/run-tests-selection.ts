/**
 * File-selection helpers for the tests gate runner: display paths, suite
 * manifest selection (validating before any process starts) and normalized
 * directory comparison for package sweeps.
 */
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../src/core/os/index.js";
import type { HostPlatform } from "../src/core/os/types.js";
import {
  listTestFiles,
  loadSuites,
  suiteProblems,
} from "../src/core/test-suites.js";

/** A path shown in gate messages, relative to the runner's cwd when possible. */
export function displayPath(file: string): string {
  const relative = hostOs().repoPath(path.relative(process.cwd(), file));
  return relative === "" ? path.basename(file) : relative;
}

/**
 * Files selected by `--suite`, or [] for an unfocused run. The manifest must
 * validate before any test process starts.
 */
export function suiteFiles(packageDir: string, suiteName?: string): string[] {
  if (suiteName === undefined) return [];
  const suites = loadSuites(packageDir);
  const problems = suiteProblems(suites, listTestFiles(packageDir));
  if (problems.length > 0) {
    for (const problem of problems) console.error(`tests gate: ${problem}`);
    process.exit(1);
  }
  const suite = suites.find((candidate) => candidate.name === suiteName);
  if (suite === undefined) {
    const known = suites.map((candidate) => candidate.name).join(", ");
    console.error(`tests gate: unknown suite ${suiteName}; known: ${known}`);
    process.exit(1);
  }
  return suite.files.map((file) => `./${file}`);
}

/**
 * A directory path normalized for comparing cwd with the package directory:
 * real path, Windows extended-path prefix removed, case-folded on Windows.
 */
export function resolvedDir(dir: string, platform: HostPlatform): string {
  let resolved: string;
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    resolved = realpath(dir);
  } catch {
    resolved = path.resolve(dir);
  }
  if (platform === "windows") {
    if (resolved.startsWith("\\\\?\\UNC\\")) {
      resolved = `\\\\${resolved.slice(8)}`;
    } else if (resolved.startsWith("\\\\?\\")) {
      resolved = resolved.slice(4);
    }
    return resolved.toLowerCase();
  }
  return resolved;
}
