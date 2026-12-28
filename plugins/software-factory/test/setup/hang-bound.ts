/**
 * Every test file runs under its suite's hang bound (`hangBoundSec`,
 * config/test-suites.json), so a case carries no budget of its own unless
 * timing is what it asserts. Loaded via the `[test] preload` in bunfig.toml.
 * Bun resets the default timeout per file and re-runs preloads for each file
 * only under `--parallel`, which the gate runner and `bun run test` pass; in a
 * serial multi-file run the bound covers the first file alone.
 */
import { setDefaultTimeout } from "bun:test";
import path from "node:path";
import { loadSuites } from "../../src/core/test-suites.js";
import { hostOs } from "../../src/core/os/index.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const testFile = hostOs().repoPath(path.relative(PACKAGE_ROOT, Bun.main));
const suite = loadSuites(PACKAGE_ROOT).find((s) => s.files.includes(testFile));

if (suite) setDefaultTimeout(suite.hangBoundSec * 1000);
