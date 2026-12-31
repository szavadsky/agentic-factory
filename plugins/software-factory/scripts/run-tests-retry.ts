/**
 * Timed-out case retries for the tests gate runner: repeat only cases whose
 * JUnit failure is a timeout, by file and case name, until each passes or
 * reaches the configured number of timeouts in a row (3 by default, counting
 * the first). Each candidate file is retried separately with only that file's
 * timed-out case names, so a same-named case in another file never reruns.
 * Retry results merge by case, so sibling cases stay. A pass after a timeout is
 * recorded as a flake; assertions and crashes never retry.
 */
import fs from "node:fs";
import {
  hasTimeout,
  mergeJunitReports,
  parseJunit,
  type ParsedCase,
  type ParsedJunit,
} from "../src/core/checks/junit.js";
import type { HostSpeedMeasurement } from "../src/core/host-speed.js";
import type { Lease } from "../src/core/lease-store-types.js";
import type { TestDurations } from "../src/core/test-durations-types.js";
import { escapeRegExp } from "../src/core/text.js";
import { recoveredFlakes, type FlakeRecord } from "./run-tests-flakes.js";
import type { RunnerHostSpeed } from "./run-tests-host-speed.js";
import { reportRetryDeadline, runTimeoutRetry } from "./run-tests-run.js";
import { retryCaseBoundMs } from "./run-tests-wall.js";
import {
  checkSuiteReport,
  normalizeReportFile,
  timedOutCases,
  unresolvedRetryCases,
  type RetryCase,
} from "./suite-report.js";

export interface TimeoutRetryOptions {
  sweepReport: ParsedJunit | undefined;
  reportPath: string;
  retryReportPath: string;
  reportBase: string;
  reportLabel: string;
  retryReportRel: string;
  requireExecuted: boolean;
  timingsPath: string;
  /** Active run budget limit for the whole tests run, in ms. */
  limitMs: number;
  /** Active run time elapsed since the run meter started, in ms. */
  activeMs: () => number;
  /** Persisted test durations used to bound each file's retry attempt. */
  durations: TestDurations;
  /** Shared wait-event log; recorded waits pause retry budgets. */
  waitsPath?: string;
  wallSec: number;
  signal: AbortSignal;
  workers: number;
  hostSpeed: HostSpeedMeasurement;
  hostSpeedTracker: RunnerHostSpeed;
  flakes: FlakeRecord[];
  timeoutAttempts: number;
  lease?: Lease;
}

export interface TimeoutRetryResult {
  hostSpeed: HostSpeedMeasurement;
  cut: boolean;
  failed: boolean;
}

interface RetryCandidateGroup {
  file: string;
  candidates: RetryCase[];
}

interface FileRetryRun {
  candidates: RetryCase[];
  report: ParsedJunit;
  retryXml: string;
  retryWall: number;
  status: number | null;
}

type FileRetryOutcome =
  | { kind: "ok"; hostSpeed: HostSpeedMeasurement; run: FileRetryRun }
  | { kind: "deadline"; retryBudgetSec: number }
  | { kind: "failed" };

/**
 * Bun filters tests by the space-joined describe and test names while the
 * flat JUnit reporter joins them with `" > "`; accept either separator at
 * each boundary so a nested case name matches exactly.
 */
function caseNameRegex(name: string): string {
  return name
    .split(" > ")
    .map((part) => escapeRegExp(part))
    .join("(?: > | )");
}

function timeoutCasePattern(cases: readonly RetryCase[]): string {
  const names = [...new Set(cases.map((entry) => entry.name))];
  return `^(?:${names.map(caseNameRegex).join("|")})$`;
}

function outcomesByKey(
  report: ParsedJunit,
  base: string,
): Map<string, ParsedCase> {
  const outcomes = new Map<string, ParsedCase>();
  for (const test of report.cases) {
    if (!test.file) continue;
    const file = normalizeReportFile(test.file, base);
    if (file === "") continue;
    outcomes.set(`${file}\0${test.name}`, test);
  }
  return outcomes;
}

function retryCandidates(
  report: ParsedJunit | undefined,
  base: string,
  streaks: ReadonlyMap<string, number>,
  timeoutAttempts: number,
): RetryCase[] {
  return timedOutCases(report, base).filter(
    (entry) => (streaks.get(entry.key) ?? 1) < timeoutAttempts,
  );
}

function candidatesByFile(
  candidates: readonly RetryCase[],
): RetryCandidateGroup[] {
  const groups = new Map<string, RetryCase[]>();
  for (const entry of candidates) {
    const group = groups.get(entry.file);
    if (group) group.push(entry);
    else groups.set(entry.file, [entry]);
  }
  return [...groups].map(([file, group]) => ({ file, candidates: group }));
}

function retryCandidateFailure(
  report: ParsedJunit,
  base: string,
  candidates: readonly RetryCase[],
): boolean {
  const outcomes = outcomesByKey(report, base);
  return candidates.some(
    (candidate) => outcomes.get(candidate.key)?.status === "fail",
  );
}

async function retryOneFile(
  options: TimeoutRetryOptions,
  group: RetryCandidateGroup,
  current: ParsedJunit | undefined,
  remainingMs: number,
  hostSpeed: HostSpeedMeasurement,
): Promise<FileRetryOutcome> {
  const outcomes = current
    ? outcomesByKey(current, options.reportBase)
    : new Map<string, ParsedCase>();
  const expectedAttemptMs = retryCaseBoundMs({
    file: group.file,
    candidateDurationsMs: group.candidates.map(
      (entry) => outcomes.get(entry.key)?.durationMs,
    ),
    durations: options.durations,
    hostSlowdown: hostSpeed.slowdown,
  });
  const attemptStarted = options.activeMs();
  const retry = await runTimeoutRetry({
    file: group.file,
    testNamePattern: timeoutCasePattern(group.candidates),
    timingsPath: options.timingsPath,
    reportPath: options.retryReportPath,
    remainingMs,
    expectedAttemptMs,
    ...(options.waitsPath ? { waitsPath: options.waitsPath } : {}),
    signal: options.signal,
    workers: options.workers,
    hostSpeedSlowdown: hostSpeed.slowdown,
    lease: options.lease,
  });
  if (retry.timedOut) {
    return { kind: "deadline", retryBudgetSec: retry.retryBudgetSec };
  }
  const retryWall = Math.max(0, options.activeMs() - attemptStarted) / 1000;
  const retryCheck = checkSuiteReport({
    reportPath: options.retryReportPath,
    selected: [group.file],
    ...(options.requireExecuted ? { requireExecuted: true } : {}),
    base: options.reportBase,
    label: `retry for ${options.reportLabel}`,
    reportRel: options.retryReportRel,
  });
  if (!retryCheck.ok) {
    console.error(retryCheck.message);
    return { kind: "failed" };
  }
  const nextHostSpeed = hasTimeout(retryCheck.report)
    ? await options.hostSpeedTracker.remeasureAfterTimeout()
    : hostSpeed;
  const unresolved = unresolvedRetryCases(
    group.candidates,
    retryCheck.report,
    options.reportBase,
  );
  if (unresolved.length > 0) {
    console.error(
      `tests gate: retry for ${options.reportLabel} left unresolved case(s): ${unresolved.join(", ")}`,
    );
    return { kind: "failed" };
  }
  return {
    kind: "ok",
    hostSpeed: nextHostSpeed,
    run: {
      candidates: group.candidates,
      report: retryCheck.report,
      retryXml: fs.readFileSync(options.retryReportPath, "utf8"),
      retryWall,
      status: retry.status,
    },
  };
}

function mergeRetryOutcome(
  options: TimeoutRetryOptions,
  run: FileRetryRun,
  current: ParsedJunit | undefined,
  streaks: Map<string, number>,
): ParsedJunit {
  const normalizeFile = (file: string): string =>
    normalizeReportFile(file, options.reportBase);
  options.flakes.push(
    ...recoveredFlakes(current, run.report, run.retryWall, normalizeFile),
  );
  const mergedXml = mergeJunitReports(
    fs.readFileSync(options.reportPath, "utf8"),
    run.retryXml,
    run.candidates.map((entry) => ({ file: entry.file, name: entry.name })),
    normalizeFile,
  );
  fs.writeFileSync(options.reportPath, mergedXml);
  const outcomes = outcomesByKey(run.report, options.reportBase);
  for (const candidate of run.candidates) {
    const outcome = outcomes.get(candidate.key);
    if (outcome?.status === "fail" && outcome.timedOut) {
      streaks.set(candidate.key, (streaks.get(candidate.key) ?? 1) + 1);
    } else {
      streaks.delete(candidate.key);
    }
  }
  return parseJunit(mergedXml);
}

export async function retryTimedOutCases(
  options: TimeoutRetryOptions,
): Promise<TimeoutRetryResult> {
  let hostSpeed = options.hostSpeed;
  let cut = false;
  let failed = false;
  const streaks = new Map<string, number>();
  const initial = timedOutCases(options.sweepReport, options.reportBase);
  for (const entry of initial) streaks.set(entry.key, 1);
  if (initial.length > 0) {
    hostSpeed = await options.hostSpeedTracker.remeasureAfterTimeout();
  }
  let current = options.sweepReport;
  let attempt = 1;
  while (!options.signal.aborted) {
    const candidates = retryCandidates(
      current,
      options.reportBase,
      streaks,
      options.timeoutAttempts,
    );
    if (candidates.length === 0) break;
    attempt += 1;
    console.log(
      `tests gate: re-running ${candidates.length} timed-out case(s) (attempt ${attempt}/${options.timeoutAttempts}): ${candidates.map((entry) => entry.label).join(", ")}`,
    );
    const runs: FileRetryRun[] = [];
    let stopped = false;
    for (const group of candidatesByFile(candidates)) {
      const remainingMs = Math.max(0, options.limitMs - options.activeMs());
      const outcome = await retryOneFile(
        options,
        group,
        current,
        remainingMs,
        hostSpeed,
      );
      if (outcome.kind === "deadline") {
        reportRetryDeadline(
          outcome.retryBudgetSec,
          options.wallSec,
          group.candidates.map((entry) => entry.label),
        );
        await options.hostSpeedTracker.remeasureAfterTimeoutQuietly();
        cut = true;
        failed = true;
        stopped = true;
        break;
      }
      if (outcome.kind === "failed") {
        failed = true;
        stopped = true;
        break;
      }
      hostSpeed = outcome.hostSpeed;
      runs.push(outcome.run);
    }
    if (stopped) break;
    if (
      runs.some(
        (run) =>
          run.status !== 0 &&
          !retryCandidateFailure(
            run.report,
            options.reportBase,
            run.candidates,
          ),
      )
    ) {
      failed = true;
      break;
    }
    for (const run of runs) {
      current = mergeRetryOutcome(options, run, current, streaks);
    }
  }
  return { hostSpeed, cut, failed };
}
