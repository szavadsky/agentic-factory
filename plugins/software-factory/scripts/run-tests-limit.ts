/**
 * The tests runner's run-limit decision: use the run budget handed down by
 * the gate when there is one, otherwise compute it from the persisted
 * durations, the selected test files, the workers and the measured host
 * speed. Legacy `FACTORY_SUITE_TIMEOUT_SEC` and gate-deadline bounds still
 * cap the wall when set, and the sweep's finished durations are recorded back
 * to the durable store after the run.
 */
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../src/core/text.js";
import {
  formatDurationSec,
  formatRunBudget,
  readRunBudgetEnv,
  type RunBudget,
} from "../src/core/run-budget.js";
import { computeSuiteLimit, type SuiteLimit } from "../src/core/suite-limit.js";
import { failedTests, type ParsedJunit } from "../src/core/checks/junit.js";
import {
  emptyTestDurations,
  formatFlowSlowdownConcern,
  readTestDurations,
  recordFlowTimings,
  recordTestTimings,
  resolveTestDurationsPath,
  writeTimingConcerns,
  type FlowSlowdownConcern,
  type FlowTimingObservation,
  type TestDurations,
} from "../src/core/test-durations.js";
import { listTestFiles } from "../src/core/test-suites.js";
import { walkFiles } from "../src/core/files.js";
import { positiveSecEnv } from "./run-tests-env.js";
import { GATE_DEADLINE_ENV } from "../src/kernel/gates-deadline.js";
import {
  checkSuiteReport,
  formatSkippedOnlyFiles,
  normalizeReportFile,
} from "./suite-report.js";

/** Whether one path argument names a test file bun can run. */
export function isTestFileArg(arg: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(arg);
}

/** The selected test files a computed limit counts. */
export function testsForBudget(options: {
  packageDir: string;
  cwd: string;
  forwarded: readonly string[];
  expectedFiles: readonly string[] | undefined;
  sweepingPackage: boolean;
}): string[] {
  if (options.expectedFiles !== undefined) return [...options.expectedFiles];
  const explicit = options.forwarded.filter(isTestFileArg);
  if (explicit.length > 0) return explicit;
  const discovered: string[] = [];
  for (const arg of options.forwarded) {
    if (arg.startsWith("-")) continue;
    const resolved = path.resolve(options.cwd, arg);
    if (!fs.existsSync(resolved)) continue;
    if (fs.statSync(resolved).isDirectory()) {
      for (const file of walkFiles(resolved, isTestFileArg)) {
        discovered.push(path.relative(options.cwd, file));
      }
    } else if (isTestFileArg(resolved)) {
      discovered.push(path.relative(options.cwd, resolved));
    }
  }
  if (discovered.length > 0) return discovered;
  if (options.sweepingPackage) return listTestFiles(options.packageDir);
  return walkFiles(options.cwd, isTestFileArg).map((file) =>
    path.relative(options.cwd, file),
  );
}

function capBudget(
  budget: RunBudget,
  limitMs: number,
  name: string,
): RunBudget {
  if (limitMs >= budget.limitMs) return budget;
  return {
    version: 1,
    limitMs,
    parts: [...budget.parts, { name, value: formatDurationSec(limitMs) }],
  };
}

export interface ResolvedRunWall {
  budget: RunBudget;
  /** Effective wall in seconds from this point on (never below 0.001). */
  wallSec: number;
  /** Persisted test durations loaded for computing the limit and retry bounds. */
  durations: TestDurations;
}

/**
 * Positive gate deadline timestamp in milliseconds from the environment, or
 * undefined when absent, blank, or invalid.
 */
export function gateDeadlineMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env[GATE_DEADLINE_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Effective sweep-plus-retry budget in seconds after admission returns:
 * clamps `suiteTimeoutSec` to the remaining time until
 * `FACTORY_GATE_DEADLINE_AT_MS` when set (floored at 0.001s so an already
 * expired deadline stays positive), so time spent waiting before the run is
 * counted against the gate wall rather than resetting it.
 */
export function remainingSuiteTimeoutSec(
  suiteTimeoutSec: number,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): number {
  const gateDeadlineAtMs = gateDeadlineMs(env);
  if (gateDeadlineAtMs === undefined) return suiteTimeoutSec;
  const remainingSec = Math.max(0.001, (gateDeadlineAtMs - nowMs) / 1000);
  return Math.min(suiteTimeoutSec, Number(remainingSec.toFixed(3)));
}

/**
 * Resolves this runner's budget: handed down when present, else computed from
 * durations, selected tests, workers and host speed. A malformed handed budget
 * throws; a malformed duration history warns and counts all tests unknown.
 */
export function resolveRunWall(options: {
  packageDir: string;
  cwd: string;
  forwarded: readonly string[];
  expectedFiles: readonly string[] | undefined;
  sweepingPackage: boolean;
  workers: number;
  hostSlowdown: number;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}): ResolvedRunWall {
  const env = options.env ?? process.env;
  const handed = readRunBudgetEnv(env);
  let durations = emptyTestDurations();
  const storePath = resolveTestDurationsPath(options.cwd, env);
  try {
    durations = readTestDurations(storePath);
  } catch (error) {
    console.error(
      `tests gate: duration history unreadable (${storePath}): ${errorMessage(error)}; counting selected tests unknown`,
    );
  }
  let budget = handed;
  if (budget === undefined) {
    const limit: SuiteLimit = computeSuiteLimit({
      tests: testsForBudget({
        packageDir: options.packageDir,
        cwd: options.cwd,
        forwarded: options.forwarded,
        expectedFiles: options.expectedFiles,
        sweepingPackage: options.sweepingPackage,
      }),
      durations,
      workers: options.workers,
      hostSlowdown: options.hostSlowdown,
    });
    budget = limit.budget;
  }
  const envCapSec = positiveSecEnv("FACTORY_SUITE_TIMEOUT_SEC", 0, env);
  if (envCapSec > 0) {
    budget = capBudget(budget, Math.round(envCapSec * 1000), "suiteTimeoutCap");
  }
  if (handed !== undefined) {
    const wallSec = budget.limitMs / 1000;
    return { budget, wallSec, durations };
  }
  const wallSec = remainingSuiteTimeoutSec(
    budget.limitMs / 1000,
    env,
    options.nowMs,
  );
  if (gateDeadlineMs(env) !== undefined) {
    const deadlineCapMs = Math.max(1, Math.round(wallSec * 1000));
    if (deadlineCapMs < budget.limitMs) {
      budget = capBudget(budget, deadlineCapMs, "gateDeadlineCap");
    }
  }
  return { budget, wallSec, durations };
}

/** Prints the run limit and its parts as the run budget line. */
export function printRunBudget(budget: RunBudget): void {
  console.error(`tests gate: run budget ${formatRunBudget(budget)}`);
}

/**
 * Persists the sweep's finished-file durations, recording failure as a
 * warning so an advisory timing store never fails a test run.
 */
export function recordRunDurations(options: {
  cwd: string;
  timingsPath: string;
  hostSlowdown: number;
  env?: NodeJS.ProcessEnv;
}): void {
  try {
    recordTestTimings({
      storePath: resolveTestDurationsPath(options.cwd, options.env),
      timingsPath: options.timingsPath,
      hostSlowdown: options.hostSlowdown,
    });
  } catch (error) {
    console.error(
      `tests gate: could not record test durations: ${errorMessage(error)}`,
    );
  }
}

/**
 * Persists passing end-to-end flow durations from the final JUnit report with
 * the run's host slowdown, logs and writes any slowdown concerns beyond the
 * usual spread, and never fails the run on store or I/O errors.
 */
export function recordRunFlowDurations(options: {
  cwd: string;
  report: ParsedJunit;
  reportBase: string;
  hostSlowdown: number;
  concernsPath: string | undefined;
  env?: NodeJS.ProcessEnv;
}): FlowSlowdownConcern[] {
  try {
    const observations: FlowTimingObservation[] = [];
    for (const testCase of options.report.cases) {
      if (
        testCase.status !== "pass" ||
        !testCase.file ||
        testCase.durationMs === undefined
      ) {
        continue;
      }
      observations.push({
        file: normalizeReportFile(testCase.file, options.reportBase),
        name: testCase.name,
        durationMs: testCase.durationMs,
      });
    }
    const concerns = recordFlowTimings({
      storePath: resolveTestDurationsPath(options.cwd, options.env),
      observations,
      hostSlowdown: options.hostSlowdown,
    });
    for (const concern of concerns) {
      console.error(
        `tests gate: e2e timing concern: ${formatFlowSlowdownConcern(concern)}`,
      );
    }
    if (options.concernsPath && concerns.length > 0) {
      writeTimingConcerns(options.concernsPath, concerns);
    }
    return concerns;
  } catch (error) {
    console.error(
      `tests gate: could not record e2e flow durations: ${errorMessage(error)}`,
    );
    return [];
  }
}

/**
 * Checks the final JUnit report, records passing e2e flow durations, and logs
 * any failing cases when `failed` is set. Returns the updated failed flag.
 */
export function finalizeRunReport(options: {
  reportPath: string;
  expectedFiles: readonly string[] | undefined;
  requireExecuted: boolean;
  reportBase: string;
  reportLabel: string;
  reportRel: string;
  cwd: string;
  hostSlowdown: number;
  concernsPath: string | undefined;
  failed: boolean;
  env?: NodeJS.ProcessEnv;
}): { failed: boolean; report: ParsedJunit | undefined } {
  let failed = options.failed;
  const finalCheck = checkSuiteReport({
    reportPath: options.reportPath,
    ...(options.expectedFiles !== undefined
      ? { selected: options.expectedFiles }
      : {}),
    ...(options.requireExecuted ? { requireExecuted: true } : {}),
    base: options.reportBase,
    label: options.reportLabel,
    reportRel: options.reportRel,
  });
  if (!finalCheck.ok) {
    console.error(finalCheck.message);
    failed = true;
  } else if (finalCheck.skippedOnly) {
    console.error(
      formatSkippedOnlyFiles(options.reportLabel, finalCheck.skippedOnly),
    );
  }
  const report = finalCheck.report;
  if (report) {
    recordRunFlowDurations({
      cwd: options.cwd,
      report,
      reportBase: options.reportBase,
      hostSlowdown: options.hostSlowdown,
      concernsPath: options.concernsPath,
      env: options.env,
    });
  }
  if (
    report?.suiteFailed ||
    report?.cases.some((test) => test.status === "fail")
  ) {
    failed = true;
  }
  return { failed, report };
}

/** Prints each failed test case from the final report to stderr. */
export function logFailedTests(report: ParsedJunit | undefined): void {
  for (const test of failedTests(report)) {
    console.error(test);
  }
}
