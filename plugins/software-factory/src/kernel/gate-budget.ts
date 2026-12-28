/**
 * Computes a gate's run budget per run when the gate runs a test suite:
 * reads the package's persisted test durations, measures host speed once,
 * spreads the expected durations over the workers, and adds the other suite
 * parts. A gate with an explicit declared wall keeps that wall; a suite gate
 * without one gets the computed limit instead of a fixed config value.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { stampScratchOwner } from "../core/scratch-owner.js";
import { measureHostSpeed } from "../core/host-speed.js";
import type { HostSpeedMeasurement } from "../core/host-speed-types.js";
import { logger } from "../core/logger.js";
import type { HostPlatform } from "../core/os/types.js";
import { SUITE_OVERHEAD_MS, computeSuiteLimit } from "../core/suite-limit.js";
import { testWorkers } from "../core/test-slots.js";
import {
  emptyTestDurations,
  readTestDurations,
  testDurationsPath,
} from "../core/test-durations.js";
import type { TestDurations } from "../core/test-durations-types.js";
import { loadSuites } from "../core/test-suites.js";
import { errorMessage } from "../core/text.js";
import { shellTokens, type ParseEntry } from "../core/shell-quote.js";
import { validWallSec } from "./gates-deadline.js";
import type { ResolvedGateBudget } from "./gate-budget-types.js";
import type { GateConfig } from "./types.js";

export type { ResolvedGateBudget } from "./gate-budget-types.js";

/** Extra overhead for the clean-export package gates that also run the fast suite. */
const PACKAGE_GATES_OVERHEAD_MS = 180_000;

interface SuiteTarget {
  packageDir: string;
  suiteFiles: string[];
  extraOverheadMs: number;
}

function hasConfig(packageDir: string): boolean {
  return fs.existsSync(path.join(packageDir, "config", "test-suites.json"));
}

function suiteFilesFor(
  packageDir: string,
  suiteName: string,
): string[] | undefined {
  if (!hasConfig(packageDir)) return undefined;
  let suites: ReturnType<typeof loadSuites>;
  try {
    suites = loadSuites(packageDir);
  } catch (error) {
    logger.warn(
      `[factory] could not read test suites of ${packageDir}: ${errorMessage(error)}`,
    );
    return undefined;
  }
  return suites.find((suite) => suite.name === suiteName)?.files;
}

function isControlOperator(entry: ParseEntry): boolean {
  return typeof entry === "object" && "op" in entry && entry.op !== "glob";
}

function namedSuite(tokens: ParseEntry[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (typeof token !== "string") continue;
    if (token.startsWith("--suite=")) {
      const suite = token.slice("--suite=".length);
      if (suite) return suite;
    } else if (token === "--suite") {
      const suite = tokens[i + 1];
      if (typeof suite === "string" && suite) return suite;
    }
  }
  return undefined;
}

function commandCd(tokens: ParseEntry[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "cd") continue;
    const prev = tokens[i - 1];
    if (prev !== undefined && !isControlOperator(prev)) continue;
    const dir = tokens[i + 1];
    if (typeof dir === "string" && dir) return dir;
  }
  return undefined;
}

/** The package and suite a gate command runs, when it names one. */
function suiteTarget(cwd: string, command: string): SuiteTarget | undefined {
  const tokens = shellTokens(command);
  const suite = namedSuite(tokens);
  if (suite) {
    const cd = commandCd(tokens);
    const candidates = [
      ...(cd ? [path.resolve(cwd, cd)] : []),
      path.resolve(cwd),
    ];
    for (const packageDir of new Set(candidates)) {
      const files = suiteFilesFor(packageDir, suite);
      if (files) {
        return { packageDir, suiteFiles: files, extraOverheadMs: 0 };
      }
    }
    return undefined;
  }
  const gatesAt = tokens.findIndex(
    (token) =>
      typeof token === "string" && /(?:^|[\\/])gates\.(?:sh|ts)$/.test(token),
  );
  const gatesDir = gatesAt >= 0 ? tokens[gatesAt + 1] : undefined;
  const packageGatesDir =
    gatesAt >= 0 &&
    tokens[gatesAt + 2] === "fast" &&
    typeof gatesDir === "string"
      ? gatesDir
      : undefined;
  if (packageGatesDir) {
    const packageDir = path.resolve(cwd, packageGatesDir);

    const files = suiteFilesFor(packageDir, "fast");
    if (files) {
      return {
        packageDir,
        suiteFiles: files,
        extraOverheadMs: PACKAGE_GATES_OVERHEAD_MS,
      };
    }
  }
  return undefined;
}

function isExplicitWall(gate: GateConfig, platform: HostPlatform): boolean {
  if (validWallSec(gate.timeoutSec) !== undefined) return true;
  return (
    platform === "windows" && validWallSec(gate.windowsTimeoutSec) !== undefined
  );
}

/**
 * Resolves a gate's computed run budget, or undefined when the gate keeps an
 * explicit declared wall or is not a test-suite gate.
 */
export async function resolveGateRunBudget(options: {
  cwd: string;
  gate: GateConfig;
  command: string;
  platform: HostPlatform;
  env?: Record<string, string | undefined>;
}): Promise<ResolvedGateBudget | undefined> {
  if (isExplicitWall(options.gate, options.platform)) return undefined;
  const target = suiteTarget(options.cwd, options.command);
  if (target === undefined) return undefined;

  const durationsPath = testDurationsPath(target.packageDir);
  let durations: TestDurations = emptyTestDurations();
  try {
    durations = readTestDurations(durationsPath);
  } catch (error) {
    logger.warn(
      `[factory] gate ${options.gate.id}: test duration history unreadable: ${errorMessage(error)}; counting selected tests unknown`,
    );
  }

  let hostSpeed: HostSpeedMeasurement | undefined;
  try {
    hostSpeed = await measureHostSpeed();
  } catch (error) {
    logger.warn(
      `[factory] gate ${options.gate.id}: host speed measurement failed: ${errorMessage(error)}`,
    );
  }
  const env = { ...process.env, ...options.env };
  const workers = testWorkers(env as NodeJS.ProcessEnv);
  const limit = computeSuiteLimit({
    tests: target.suiteFiles,
    durations,
    workers,
    hostSlowdown: hostSpeed?.slowdown ?? 1,
    overheadMs: SUITE_OVERHEAD_MS + target.extraOverheadMs,
  });
  return {
    budget: limit.budget,
    durationsPath,
    ...(hostSpeed ? { hostSpeed } : {}),
  };
}

/** The temp directory holding one computed gate's shared wait log. */
export function createGateWaitLog(): { dir: string; waitsPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-gate-budget-"));
  stampScratchOwner(dir);
  const waitsPath = path.join(dir, "waits.jsonl");
  fs.writeFileSync(waitsPath, "");
  return { dir, waitsPath };
}
