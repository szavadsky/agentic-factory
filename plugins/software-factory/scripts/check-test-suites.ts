#!/usr/bin/env bun
import fs from "node:fs";
/**
 * Test-suite membership gate: every test file is in exactly one suite of
 * config/test-suites.json, and every manifest entry names a test file.
 *
 * Repo gates running `--suite <name>` must carry that suite's description as
 * their `describe` (nearest .factory/repo.yaml above the package, if any).
 *
 * Usage: bun scripts/check-test-suites.ts [package-dir]
 */
import path from "node:path";
import {
  describeProblems,
  findRepoConfig,
  listTestFiles,
  loadSuites,
  suiteProblems,
} from "./test-suites.js";

const pkg = path.resolve(process.argv[2] ?? ".");
const suites = loadSuites(pkg);
const problems = suiteProblems(suites, listTestFiles(pkg));
const repoConfig = findRepoConfig(pkg);
if (repoConfig) {
  problems.push(
    ...describeProblems(suites, fs.readFileSync(repoConfig, "utf8")),
  );
}
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log("test suites: every test file is in exactly one suite");
