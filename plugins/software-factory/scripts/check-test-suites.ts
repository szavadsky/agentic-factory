#!/usr/bin/env bun
/**
 * Test-suite membership gate: every test file is in exactly one suite of
 * config/test-suites.json, and every manifest entry names a test file.
 *
 * Usage: bun scripts/check-test-suites.ts [package-dir]
 */
import path from "node:path";
import { listTestFiles, loadSuites, suiteProblems } from "./test-suites.js";

const pkg = path.resolve(process.argv[2] ?? ".");
const problems = suiteProblems(loadSuites(pkg), listTestFiles(pkg));
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log("test suites: every test file is in exactly one suite");
