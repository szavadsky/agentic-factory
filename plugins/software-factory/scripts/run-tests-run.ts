/**
 * One `bun test` run of the tests gate: spawned through the production
 * `runProcess` under its own seam, so the timeout/abort group kill bounds
 * it and ending the seam reaps surviving workers before return. Also the
 * suite deadline report, the retry of timed-out cases, and the timings reads
 * behind the gate's wall line.
 */
import fs from "node:fs";
import { removeFileSync } from "../src/core/fs-retry.js";
import { HOST_SPEED_SLOWDOWN_ENV } from "../src/core/host-speed.js";
import { runProcess } from "../src/core/proc.js";
import {
  nestedSeamId,
  parseSeamMarker,
  SEAM_ENV,
  setLaunchId,
} from "../src/core/seam-marker.js";
import {
  captureSeamTree,
  endSeam,
  trackSeamGroup,
} from "../src/core/seam-processes.js";
import { normalizeTestFile } from "../src/core/test-durations.js";
import type { CapturedGroup } from "../src/core/types.js";
import { TESTS_GATE_RUNNER_ENV } from "./gate-lease-env.js";
import { testEnvSet } from "./run-tests-env.js";
import type {
  BunRunContext,
  BunRunResult,
  RetryRunOptions,
  RetryRunResult,
} from "./run-tests-run-types.js";
import { retryBudgetMsFor } from "./run-tests-wall.js";

/**
 * Per-case timeout for a package without its own. This package's preload
 * (test/setup/hang-bound.ts) replaces it with each suite's hang bound.
 */
const TEST_TIMEOUT_MS = 60_000;

interface FileTimings {
  version: number;
  files: Record<string, number>;
}

/** The slowest finished files in the timings file, slowest first. */
export function slowestFiles(
  timingsPath: string,
  limit: number,
): Array<[string, number]> {
  try {
    const raw = fs.readFileSync(timingsPath, "utf8");
    const parsed = JSON.parse(raw) as FileTimings;
    return Object.entries(parsed.files)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
  } catch {
    return [];
  }
}

function timingFiles(timingsPath: string): string[] {
  try {
    const raw = fs.readFileSync(timingsPath, "utf8");
    const parsed = JSON.parse(raw) as FileTimings;
    return Object.keys(parsed.files);
  } catch {
    return [];
  }
}

/**
 * Report that the suite deadline stopped the run, with the slowest finished
 * files and the selected files that never finished, when either is known.
 */
export function reportSuiteDeadline(
  timingsPath: string,
  timeoutSec: number,
  candidates: readonly string[],
): void {
  console.error(`tests gate: suite deadline ${timeoutSec}s exceeded`);
  const slowest = slowestFiles(timingsPath, 5);
  const finished = new Set(timingFiles(timingsPath).map(normalizeTestFile));
  const unfinished = candidates.filter(
    (file) => !finished.has(normalizeTestFile(file)),
  );
  if (slowest.length === 0 && unfinished.length === 0) return;
  const slowestText = slowest
    .map(([file, ms]) => `${file} ${(ms / 1000).toFixed(1)}s`)
    .join(", ");
  console.error(
    `tests gate: slowest: ${slowestText}; unfinished: ${unfinished.join(", ")}`,
  );
}

/** Report that the retry of timed-out cases ran past its deadline. */
export function reportRetryDeadline(
  retryBudgetSec: number,
  suiteTimeoutSec: number,
  retriedCases: readonly string[],
): void {
  const seconds = (sec: number) => Number(sec.toPrecision(4));
  console.error(
    `tests gate: retry deadline ${seconds(retryBudgetSec)}s exceeded (suite timeout ${seconds(suiteTimeoutSec)}s; retrying: ${retriedCases.join(", ")})`,
  );
}

/**
 * Computes the seam id for the next sweep: adopts the enclosing launch when
 * a seam marker is inherited, and nests the sweep beneath the enclosing gate
 * seam so launch takeover still owns it.
 */
function nextSweepSeamId(): string {
  const raw = process.env[SEAM_ENV];
  const parsed = raw !== undefined ? parseSeamMarker(raw) : undefined;
  if (parsed === undefined) return nestedSeamId(undefined);
  setLaunchId(parsed.launchId);
  return nestedSeamId(parsed.seamId);
}

/**
 * Runs one bun test sweep (or the retry) under its own nested seam beneath
 * any enclosing gate seam. The production timeout/abort group kill bounds
 * the run and ending the seam reaps surviving workers before return.
 */
export async function runBunTest(
  context: BunRunContext,
  argv: string[],
  reportPath: string,
  updateTimings: boolean,
): Promise<BunRunResult> {
  const remainingMs = Math.max(0, context.budgetMs);
  if (remainingMs <= 0) {
    return { code: null, signal: null, timedOut: true };
  }
  const seamId = nextSweepSeamId();
  const spawnedAt = Date.now();
  let pid: number | undefined;
  let release: ReturnType<typeof trackSeamGroup> | undefined;
  let captured: CapturedGroup[] = [];
  let completed = false;
  let timedOutFlag = false;
  let abortedFlag = false;
  try {
    const result = await runProcess({
      cmd: [
        "bun",
        "test",
        ...(updateTimings
          ? ["--timings", context.timingsPath, "--update-timings"]
          : []),
        "--reporter=junit",
        "--reporter-junit-suites=flat",
        `--reporter-outfile=${reportPath}`,
        `--timeout=${TEST_TIMEOUT_MS}`,
        ...argv,
      ],
      cwd: process.cwd(),
      env: {
        ...(context.lease ? context.lease.env() : {}),
        [TESTS_GATE_RUNNER_ENV]: "1",
        ...testEnvSet(),
        ...(context.hostSpeedSlowdown !== undefined
          ? { [HOST_SPEED_SLOWDOWN_ENV]: String(context.hostSpeedSlowdown) }
          : {}),
      },
      seam: seamId,
      signal: context.signal,
      budget: {
        limitMs: Math.max(1, Math.round(remainingMs)),
        ...(context.waitsPath ? { waitsPath: context.waitsPath } : {}),
      },
      onOutput: (stream, chunk) => {
        (stream === "stderr" ? process.stderr : process.stdout).write(chunk);
      },
      onSpawn: (p) => {
        context.lease?.bindChild(p);
        pid = p;
        release = trackSeamGroup(process.cwd(), p, seamId);
      },
      onBeforeKill: (p) => {
        captured = captureSeamTree(p);
      },
    });
    completed = true;
    timedOutFlag = result.timedOut;
    abortedFlag = result.aborted || result.signal !== undefined;
    return {
      code: result.code,
      signal: (result.signal ?? null) as NodeJS.Signals | null,
      timedOut: result.timedOut,
    };
  } finally {
    await endSeam({
      seamId,
      pid,
      captured,
      abnormal: !completed || timedOutFlag || abortedFlag,
      release,
      roots:
        pid !== undefined && pid > 1
          ? [{ pid, spawnedAt, endedAt: Date.now() }]
          : [],
    });
  }
}

/**
 * Runs one timed-out case retry under a fresh report and the retry budget.
 */
export async function runTimeoutRetry(
  options: RetryRunOptions,
): Promise<RetryRunResult> {
  removeFileSync(options.reportPath);
  const budgetMs = retryBudgetMsFor(
    options.remainingMs,
    options.expectedAttemptMs,
  );
  const retryBudgetSec = budgetMs / 1000;
  const result = await runBunTest(
    {
      timingsPath: options.timingsPath,
      budgetMs,
      waitsPath: options.waitsPath,
      signal: options.signal,
      hostSpeedSlowdown: options.hostSpeedSlowdown,
      lease: options.lease,
    },
    [
      `--parallel=${options.workers}`,
      `--test-name-pattern=${options.testNamePattern}`,
      options.file,
    ],
    options.reportPath,
    false,
  );
  return {
    status: result.signal === null ? result.code : null,
    timedOut: result.timedOut,
    retryBudgetSec,
  };
}

/** Report the gate's wall line with the slowest finished files. */
export function reportRunWall(options: {
  activeMs: number;
  waitedMs: number;
  suiteName: string | undefined;
  forwarded: readonly string[];
  timingsPath: string;
  workers: number;
}): void {
  const slowest = slowestFiles(options.timingsPath, 5)
    .map(([file, ms]) => `${file} ${(ms / 1000).toFixed(1)}s`)
    .join(", ");
  const shape = options.suiteName
    ? `suite ${options.suiteName}; --parallel=${options.workers}; slowest: ${slowest}`
    : options.forwarded.length > 0
      ? `focused; slowest: ${slowest}`
      : `--parallel=${options.workers}; slowest: ${slowest}`;
  if (options.waitedMs > 0) {
    console.error(
      `tests gate: queue wait ${(options.waitedMs / 1000).toFixed(1)}s`,
    );
  }
  console.error(
    `tests gate: wall ${(options.activeMs / 1000).toFixed(1)}s (${shape})`,
  );
}
