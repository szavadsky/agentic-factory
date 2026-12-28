#!/usr/bin/env bun
/**
 * Tests gate runner.
 * `--parallel` implies `--isolate`: Bun gives every file a
 * fresh global object, module registry, environment and process listeners, so
 * files share neither tmp repos nor process-wide state.
 *
 * Re-run policy: Only timed-out cases are repeated, keyed by file and case
 * name, up to `FACTORY_TIMEOUT_ATTEMPTS` attempts per case (default 3,
 * counting the first), bounded and never past the run's wall
 * (`scripts/run-tests-wall.ts`). A sweep that uses up a gate's wall ends as
 * the gate's timeout, which the kernel reruns alone. Assertion failures and
 * crashes are not repeated. Retries merge by case: a green attempt replaces
 * only its timed-out cases while leaving the other cases from the earlier
 * run, and a case timed out in an earlier attempt and green in a later one is
 * a flake. When the gate exports FACTORY_FLAKE_PATH the run leaves a JSON
 * record of those tests (file, test, retry wall, host load) there for the
 * kernel to read after this process exits. A green retry must account for
 * every timed-out case (same normalized file and name, not skipped) before
 * its cases replace the earlier ones, so a passing sibling case or file
 * cannot erase an unresolved case or earn its flake credit.
 *
 * Each bun test run goes through `runProcess` under its own seam, so the
 * production timeout/abort group kill bounds it and ending the seam reaps
 * surviving workers before a retry or lease release; no bun worker outlives
 * this runner. A nested sweep seam likewise settles its workers, and an
 * unresolved settlement exits 126 as infra before any retry. It also leaves
 * its failure record (with this invocation's token) at
 * FACTORY_SETTLEMENT_PATH when declared, ahead of the exit 126.
 *
 * `--suite <name>` runs the files src/core/test-suites.ts assigns to that
 * suite, as one parallel run; an unknown name or
 * a manifest that does not partition the test files exits 1 before any test
 * runs. Extra argv after it still forwards. When the gate exports
 * FACTORY_RUN_CONDITIONS_PATH the run writes its worker count and suite there
 * for the kernel's runtime comparison. The final report's case files must
 * equal the selected files after declared skips. A named suite additionally
 * requires at least one executed case in the run (declared skip/quarantine
 * exclusions are removed first and never count as execution): an empty or
 * wholly-disabled selection fails by suite name before any test process
 * starts, and a run with no executed case fails the final check and the retry
 * check. Selected files whose reported cases are all skipped are listed in
 * the gate result. Explicit non-suite file probes keep the declared-skip exit.
 *
 * Admission: a run takes the repo's configured test gate lease (its
 * semaphores and resource minimum) before spawning bun; a repo with no test
 * gate runs without a lease. A run already covered by an outer lease acquires
 * nothing extra. Workers follow FACTORY_GATE_CPUS when exported, else the
 * lease's CPU share, capped at 6. A wait timeout exits 126 and records its
 * holders at FACTORY_TESTS_GATE_REFUSAL_PATH when declared.
 *
 * Run limit: the gate computes its wall from persisted per-file durations
 * adjusted for host speed, or uses a run budget handed by the kernel; finished
 * file durations are persisted back for later runs.
 *
 * Extra argv forwards to `bun test`: a focused run names exact files.
 */
import fs from "node:fs";
import path from "node:path";
import { failedFiles, failedTests } from "../src/core/checks/junit.js";
import {
  readHostSpeedSeedEnv,
  type HostSpeedMeasurement,
} from "../src/core/host-speed.js";
import { hostOs } from "../src/core/os/index.js";
import {
  beginRunWait,
  RUN_WAITS_PATH_ENV,
  startRunWaitMeter,
  type RunBudget,
} from "../src/core/run-budget.js";
import { stampScratchOwner } from "../src/core/scratch-owner.js";
import { SeamCleanupUnresolvedError } from "../src/core/seam-processes.js";
import { GATE_CPUS_ENV, testWorkers } from "../src/core/test-workers.js";
import { gateCpuShare } from "../src/kernel/gates-cpus.js";
import { errorMessage } from "../src/core/text.js";
import { skippedTestFiles } from "../src/kernel/cicd-skip.js";
import type { GateRunConditions } from "../src/kernel/run-conditions-types.js";
import type { FlakeRecord } from "./run-tests-flakes.js";
import { timeoutAttemptsFromEnv } from "./run-tests-env.js";
import { retryTimedOutCases } from "./run-tests-retry.js";
import {
  isTestFileArg,
  printRunBudget,
  recordRunDurations,
  recordRunFlowDurations,
  resolveRunWall,
} from "./run-tests-limit.js";
import { createRunnerHostSpeed } from "./run-tests-host-speed.js";
import {
  reportRunWall,
  reportSuiteDeadline,
  runBunTest,
} from "./run-tests-run.js";
import type { BunRunContext, BunRunResult } from "./run-tests-run-types.js";
import {
  removeScratchDir,
  scratchRoot,
  sweepStaleScratch,
} from "./run-tests-scratch.js";
import { displayPath, resolvedDir, suiteFiles } from "./run-tests-selection.js";
import {
  declaredSettlementPath,
  declaredSettlementToken,
  recordSettlementFailure,
} from "./run-tests-settlement.js";
import {
  resolveGateLeaseRequest,
  type ResolvedGateLeaseRequest,
} from "./gate-lease-config.js";
import { acquireRunGateLease } from "./run-tests-gate-admission.js";
import {
  declaredGateRefusalPath,
  failGateAdmission,
} from "./run-tests-gate-refusal.js";
import { testsGateWaitMs } from "./gate-lease-env.js";
import { awaitGateKill } from "./run-tests-wall.js";
import {
  checkSuiteReport,
  formatSkippedOnlyFiles,
  timedOutCases,
} from "./suite-report.js";
import { loadQuarantine, quarantinedFiles } from "./test-quarantine.js";
import { listTestFiles, omitSkipped } from "../src/core/test-suites.js";
import { TIMING_CONCERNS_PATH_ENV } from "../src/core/test-durations.js";

function workersForGate(
  env: NodeJS.ProcessEnv,
  request: ResolvedGateLeaseRequest | undefined,
): number {
  const exported = Number(env[GATE_CPUS_ENV]);
  if (Number.isSafeInteger(exported) && exported > 0) return testWorkers(env);
  const share = gateCpuShare(request?.minimum);
  return testWorkers(
    share === undefined ? env : { ...env, [GATE_CPUS_ENV]: String(share) },
  );
}

/**
 * Scratch dir for this run, created only after the lease is acquired (below)
 * and removed on every exit path via `removeScratch()`.
 */
let tmpDir: string | undefined;
let timingsPath = "";
let retryJunitPath = "";

/** Remove the scratch dir if it was created, retrying transient locks. */
function removeScratch(): void {
  if (tmpDir === undefined) return;
  const dir = tmpDir;
  tmpDir = undefined;
  removeScratchDir(dir);
}
/**
 * Where this run writes its JUnit report. A gate that declares
 * `format: { junit: ... }` passes the absolute path in the environment; the
 * report then stays there for the kernel to read, so the bun gate is read from
 * the same file it wrote. A direct run keeps it in its own temp dir.
 */
const declaredJunit = process.env.FACTORY_JUNIT_PATH;
let junitPath = declaredJunit ? path.resolve(declaredJunit) : "";
if (declaredJunit) fs.mkdirSync(path.dirname(junitPath), { recursive: true });
const declaredFlakes = process.env.FACTORY_FLAKE_PATH;
const flakePath = declaredFlakes ? path.resolve(declaredFlakes) : undefined;
if (flakePath) {
  fs.mkdirSync(path.dirname(flakePath), { recursive: true });
  // A clean run must not inherit the previous run's record.
  fs.rmSync(flakePath, { force: true });
}
const declaredTimingConcerns = process.env[TIMING_CONCERNS_PATH_ENV];
const timingConcernsPath = declaredTimingConcerns
  ? path.resolve(declaredTimingConcerns)
  : undefined;
if (timingConcernsPath) {
  fs.mkdirSync(path.dirname(timingConcernsPath), { recursive: true });
  fs.rmSync(timingConcernsPath, { force: true });
}
const gateRefusalPath = declaredGateRefusalPath();
const settlementPath = declaredSettlementPath();
const settlementToken = declaredSettlementToken();
const flakes: FlakeRecord[] = [];

const packageDir = path.resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const suiteFlag = argv.indexOf("--suite");
const suiteName = suiteFlag >= 0 ? argv[suiteFlag + 1] : undefined;
if (suiteFlag >= 0 && (suiteName === undefined || suiteName.startsWith("--"))) {
  console.error("tests gate: --suite needs a name");
  process.exit(1);
}
const rest =
  suiteFlag >= 0
    ? argv.filter((_, i) => i !== suiteFlag && i !== suiteFlag + 1)
    : argv;
const skipped = skippedTestFiles(process.env);
const suiteSelected = suiteFiles(packageDir, suiteName);
const selected = [...suiteSelected, ...rest];
const platform = hostOs().platform;
const quarantined = quarantinedFiles(loadQuarantine(packageDir), platform);
const quarantineApplies = suiteName !== undefined || selected.length === 0;
const omissions = quarantineApplies ? [...skipped, ...quarantined] : skipped;
/**
 * Whether this unfocused run sweeps this package itself: nothing was
 * selected and the cwd resolves to the package dir. A sweep from another
 * cwd keeps bun discovery there instead of forwarding this package's files.
 */
const sweepingPackage =
  selected.length === 0 &&
  resolvedDir(process.cwd(), platform) === resolvedDir(packageDir, platform);
const baseList =
  sweepingPackage && omissions.length > 0
    ? listTestFiles(packageDir).map((file) => `./${file}`)
    : selected;
const quarantinedOmitted = quarantineApplies
  ? baseList.length - omitSkipped(baseList, quarantined, packageDir).length
  : 0;
if (quarantinedOmitted > 0) {
  console.error(
    `tests gate: quarantined on ${platform}: ${quarantinedOmitted} file(s)`,
  );
}
const forwarded = omitSkipped(baseList, omissions, packageDir);
if (
  suiteName !== undefined &&
  omitSkipped(suiteSelected, omissions, packageDir).length === 0
) {
  console.error(
    suiteSelected.length === 0
      ? `tests gate: suite ${suiteName}: empty suite; no test files selected, nothing to run`
      : `tests gate: suite ${suiteName}: every selected test file is disabled by the CI/CD skip list or quarantined on ${platform}; nothing to run`,
  );
  // No stale report may pass for a selection that executed nothing.
  if (declaredJunit) fs.rmSync(junitPath, { force: true });
  process.exit(1);
}
if (forwarded.length === 0 && (skipped.length > 0 || quarantinedOmitted > 0)) {
  console.error(
    skipped.length > 0
      ? "tests gate: every selected test file is disabled by the CI/CD skip list; nothing to run"
      : `tests gate: every selected test file is quarantined on ${platform}; nothing to run`,
  );
  // An explicit all-skipped selection writes no report and leaves no stale one.
  if (declaredJunit) fs.rmSync(junitPath, { force: true });
  process.exit(0);
}
const reportBase = suiteName !== undefined ? packageDir : process.cwd();
const expectedFiles =
  suiteName !== undefined || forwarded.some(isTestFileArg)
    ? forwarded.filter(isTestFileArg)
    : undefined;
const reportLabel =
  suiteName !== undefined
    ? `suite ${suiteName}`
    : expectedFiles !== undefined
      ? "focused run"
      : "tests run";
const leaseGateId =
  suiteName === undefined || suiteName === "fast" ? "tests" : suiteName;
let gateLeaseRequest: ResolvedGateLeaseRequest | undefined;
try {
  gateLeaseRequest = resolveGateLeaseRequest({ gateId: leaseGateId });
} catch (error) {
  failGateAdmission({
    label: "tests gate",
    recordPath: gateRefusalPath,
    detail: errorMessage(error),
    semaphores: [],
    timeoutMs: testsGateWaitMs(process.env),
    holders: [],
    exceeded: false,
  });
}
const WORKERS = workersForGate(process.env, gateLeaseRequest);
const runs: string[][] =
  forwarded.length > 0
    ? [[`--parallel=${WORKERS}`, ...forwarded]]
    : [[`--parallel=${WORKERS}`]];
const abortController = new AbortController();
let interrupted: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = signal;
    abortController.abort();
  });
}

let gateLease: Awaited<ReturnType<typeof acquireRunGateLease>>;
const endAdmissionWait = beginRunWait();
try {
  gateLease = await acquireRunGateLease({
    label: "tests gate",
    request: gateLeaseRequest,
    refusalPath: gateRefusalPath,
    signal: abortController.signal,
  });
} finally {
  endAdmissionWait();
}
sweepStaleScratch();
try {
  tmpDir = fs.mkdtempSync(path.join(scratchRoot(), "factory-tests-"));
  stampScratchOwner(tmpDir);
  timingsPath = path.join(tmpDir, "timings.json");
  retryJunitPath = path.join(tmpDir, "retry-junit.xml");
  if (!declaredJunit) junitPath = path.join(tmpDir, "junit.xml");
  const junitRel = displayPath(junitPath);
  const retryRel = displayPath(retryJunitPath);
  const waitsPath = process.env[RUN_WAITS_PATH_ENV]?.trim() || undefined;
  const active = startRunWaitMeter(waitsPath);
  let hostSpeedSeed: HostSpeedMeasurement | undefined;
  try {
    hostSpeedSeed = readHostSpeedSeedEnv();
  } catch (error) {
    console.error(
      `tests gate: host speed seed unreadable: ${errorMessage(error)}; measuring host speed`,
    );
  }
  const hostSpeed = createRunnerHostSpeed(tmpDir, undefined, hostSpeedSeed);
  let currentHostSpeed = await hostSpeed.measure();
  const sweepHostSpeed = currentHostSpeed;
  let runBudget: RunBudget;
  let wallSec: number;
  try {
    ({ budget: runBudget, wallSec } = resolveRunWall({
      packageDir,
      cwd: process.cwd(),
      forwarded,
      expectedFiles,
      sweepingPackage,
      workers: WORKERS,
      hostSlowdown: sweepHostSpeed.slowdown,
    }));
  } catch (error) {
    console.error(`tests gate: ${errorMessage(error)}`);
    removeScratch();
    process.exit(1);
  }
  printRunBudget(runBudget);
  const sweepContext = (): BunRunContext => ({
    timingsPath,
    budgetMs: Math.max(0, runBudget.limitMs - active.activeMs()),
    waitsPath,
    signal: abortController.signal,
    hostSpeedSlowdown: sweepHostSpeed.slowdown,
    lease: gateLease,
  });

  function runBun(argv: string[]): Promise<BunRunResult> {
    // Each run's report must describe that run, not the previous run's.
    fs.rmSync(junitPath, { force: true });
    return runBunTest(sweepContext(), argv, junitPath, true);
  }

  let failed = false;
  // True once a deadline killed the sweep or the retry.
  let cut = false;
  const timeoutAttempts = timeoutAttemptsFromEnv(process.env);
  for (const argv of runs) {
    if (interrupted) break;
    const result = await runBun(argv);
    if (result.timedOut) {
      reportSuiteDeadline(
        timingsPath,
        wallSec,
        expectedFiles ?? forwarded.filter(isTestFileArg),
      );
      await hostSpeed.remeasureAfterTimeoutQuietly();
      cut = true;
      failed = true;
      break;
    }
    if (result.signal !== null || result.code !== 0) {
      const sweepRead = checkSuiteReport({
        reportPath: junitPath,
        base: reportBase,
        label: reportLabel,
        reportRel: junitRel,
      });
      const sweepReport = sweepRead.report;
      if (
        interrupted === undefined &&
        timedOutCases(sweepReport, reportBase).length > 0
      ) {
        const retry = await retryTimedOutCases({
          sweepReport,
          reportPath: junitPath,
          retryReportPath: retryJunitPath,
          reportBase,
          reportLabel,
          retryReportRel: retryRel,
          requireExecuted: suiteName !== undefined,
          timingsPath,
          limitMs: runBudget.limitMs,
          activeMs: () => active.activeMs(),
          waitsPath,
          wallSec,
          signal: abortController.signal,
          workers: WORKERS,
          hostSpeed: currentHostSpeed,
          hostSpeedTracker: hostSpeed,
          flakes,
          timeoutAttempts,
          lease: gateLease,
        });
        currentHostSpeed = retry.hostSpeed;
        cut = retry.cut;
        failed = retry.failed;
        if (cut || failed) break;
      } else {
        if (failedFiles(sweepReport).length === 0) {
          // Crash detected: report files in this batch as crashed
          for (const file of argv.filter((a) => a.endsWith(".test.ts"))) {
            console.error(
              `${file}: worker exit ${result.code ?? result.signal}`,
            );
          }
        }
        failed = true;
        break;
      }
    }
  }
  recordRunDurations({
    cwd: process.cwd(),
    timingsPath,
    hostSlowdown: sweepHostSpeed.slowdown,
    env: process.env,
  });
  if (flakePath && flakes.length > 0) {
    fs.writeFileSync(flakePath, `${JSON.stringify(flakes, null, 2)}\n`);
  }
  const conditionsPath = process.env.FACTORY_RUN_CONDITIONS_PATH;
  if (conditionsPath) {
    const conditions: GateRunConditions = {
      cache: "miss",
      workers: WORKERS,
      suite: suiteName ?? null,
    };
    const resolved = path.resolve(conditionsPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, `${JSON.stringify(conditions)}\n`);
  }
  const finalCheck = checkSuiteReport({
    reportPath: junitPath,
    ...(expectedFiles !== undefined ? { selected: expectedFiles } : {}),
    ...(suiteName !== undefined ? { requireExecuted: true } : {}),
    base: reportBase,
    label: reportLabel,
    reportRel: junitRel,
  });
  if (!finalCheck.ok) {
    console.error(finalCheck.message);
    failed = true;
  } else if (finalCheck.skippedOnly) {
    console.error(formatSkippedOnlyFiles(reportLabel, finalCheck.skippedOnly));
  }
  const report = finalCheck.report;
  if (report) {
    recordRunFlowDurations({
      cwd: process.cwd(),
      report,
      reportBase,
      hostSlowdown: sweepHostSpeed.slowdown,
      concernsPath: timingConcernsPath,
      env: process.env,
    });
  }
  if (
    report?.suiteFailed ||
    report?.cases.some((test) => test.status === "fail")
  ) {
    failed = true;
  }
  reportRunWall({
    activeMs: active.activeMs(),
    waitedMs: active.waitedMs(),
    suiteName,
    forwarded,
    timingsPath,
    workers: WORKERS,
  });
  if (failed) {
    for (const test of failedTests(report)) {
      console.error(test);
    }
  }
  removeScratch();
  if (cut) await awaitGateKill();
  process.exit(failed || interrupted ? 1 : 0);
} catch (error) {
  removeScratch();
  if (error instanceof SeamCleanupUnresolvedError) {
    console.error(`tests gate: sweep settlement unresolved: ${error.message}`);
    if (settlementPath)
      recordSettlementFailure(settlementPath, settlementToken, error);
    process.exit(126);
  }
  console.error(`tests gate: failed to run bun test: ${String(error)}`);
  process.exit(1);
}
