#!/usr/bin/env bun
import fs from "node:fs";
/**
 * Test-suite membership gate: every test file is in exactly one suite of
 * config/test-suites.json, and every manifest entry names a test file,
 * and every runtime read the manifest declares (`reads`) names an existing reader and matches a file.
 * Every suite states a positive whole-second `hangBoundSec`.
 * Also validates the quarantine manifest (config/test-quarantine.json)
 * alongside suite membership: every quarantined entry names a test file
 * in exactly one suite.
 *
 * Repo gates running `--suite <name>` must carry that suite's description as
 * their `describe` (nearest .factory/repo.yaml above the package, if any).
 *
 * Usage: bun scripts/check-test-suites.ts [package-dir]
 */
import path from "node:path";
import { declaredReadsProblems } from "./suite-inputs.js";
import {
  loadQuarantine,
  quarantinePath,
  quarantineProblems,
} from "./test-quarantine.js";
import {
  describeProblems,
  findRepoConfig,
  listTestFiles,
  loadSuites,
  suiteProblems,
} from "../src/core/test-suites.js";

const pkg = path.resolve(process.argv[2] ?? ".");
const suites = loadSuites(pkg);
const onDisk = listTestFiles(pkg);
const problems = [
  ...suiteProblems(suites, onDisk),
  ...declaredReadsProblems(pkg),
];
for (const suite of suites) {
  if (!Number.isInteger(suite.hangBoundSec) || suite.hangBoundSec <= 0) {
    problems.push(
      `suite ${suite.name}: hangBoundSec must be a positive whole number of seconds`,
    );
  }
}
if (!fs.existsSync(quarantinePath(pkg))) {
  problems.push(`missing quarantine manifest: ${quarantinePath(pkg)}`);
} else {
  problems.push(...quarantineProblems(loadQuarantine(pkg), suites, onDisk));
}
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
