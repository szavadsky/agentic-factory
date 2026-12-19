#!/usr/bin/env bun
/**
 * Tests gate runner.
 * `--parallel` implies `--isolate`: Bun gives every file a
 * fresh global object, module registry, environment and process listeners, so
 * files share neither tmp repos nor process-wide state.
 *
 * Re-run policy: A red run re-runs its red files once. A test red in the sweep
 * and green in the retry is a flake; when the gate exports FACTORY_FLAKE_PATH
 * the run leaves a JSON record of those tests (file, test, retry wall, host
 * load) there for the kernel to read after this process exits. A green retry
 * must account for its failed files before their suites replace the sweep's,
 * retaining the sweep's other cases and the flake record.
 *
 * Each bun test run goes through `runProcess` under its own seam, so the
 * production timeout/abort group kill bounds it and ending the seam reaps
 * surviving workers before a retry or slot release; no bun worker outlives
 * this runner. A nested sweep seam likewise settles its workers, and an
 * unresolved settlement exits 126 as infra before any retry. It also leaves
 * its failure record (with this invocation's token) at
 * FACTORY_SETTLEMENT_PATH when declared, ahead of the exit 126.
 *
 * `--suite <name>` runs the files config/test-suites.json assigns to that
 * suite (see scripts/test-suites.ts), as one parallel run; an unknown name or
 * a manifest that does not partition the test files exits 1 before any test
 * runs. Extra argv after it still forwards. When the gate exports
 * FACTORY_RUN_CONDITIONS_PATH the run writes its worker count and suite there
 * for the kernel's runtime comparison. The final report's case files must
 * equal the selected files after declared skips. A named suite additionally
 * requires executed cases: an empty, wholly skipped or wholly quarantined
 * suite selection fails by suite name before any test process starts, and a
 * skipped-only report fails the final check. Explicit non-suite file probes
 * keep the declared-skip exit.
 *
 * Admission: a run that is not nested waits for one of the host's test slots
 * (src/core/test-slots.ts) before it spawns bun, so concurrent runs from any
 * process hold at most `slots` at once; a holder runs at most
 * `floor(cpus / slots)` workers. A nested run (TEST_SLOT_HELD_ENV set by its
 * outer test process) skips admission; a slot-wait timeout exits 126 and
 * records its holders at FACTORY_SLOT_REFUSAL_PATH when declared.
 *
 * Extra argv forwards to `bun test`: a focused run names exact files.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  failedFiles,
  failedTests,
  mergeJunitReports,
} from "../src/core/checks/junit.js";
import { hostOs } from "../src/core/os/index.js";
import { stampScratchOwner } from "../src/core/scratch-owner.js";
import { SeamCleanupUnresolvedError } from "../src/core/seam-processes.js";
import {
  acquireTestSlot,
  TestSlotTimeoutError,
  TEST_SLOT_HELD_ENV,
  testSlotCount,
  testSlotDir,
  testSlotWaitMs,
  workersPerSlot,
} from "../src/core/test-slots.js";
import { skippedTestFiles } from "../src/kernel/cicd-skip.js";
import { GATE_CPUS_ENV } from "../src/kernel/gates-cpus.js";
import type { GateRunConditions } from "../src/kernel/run-conditions-types.js";
import { positiveSecEnv } from "./run-tests-env.js";
import { type FlakeRecord, recoveredFlakes } from "./run-tests-flakes.js";
import {
  reportSuiteDeadline,
  runBunTest,
  slowestFiles,
} from "./run-tests-run.js";
import type { BunRunContext, BunRunResult } from "./run-tests-run-types.js";
import {
  declaredSlotRefusalPath,
  recordSlotRefusal,
} from "./run-tests-slot-refusal.js";
import {
  declaredSettlementPath,
  declaredSettlementToken,
  recordSettlementFailure,
} from "./run-tests-settlement.js";
import { scratchRoot } from "./run-tests-scratch.js";
import { checkSuiteReport, normalizeReportFile } from "./suite-report.js";
import { loadQuarantine, quarantinedFiles } from "./test-quarantine.js";
import {
  listTestFiles,
  loadSuites,
  omitSkipped,
  suiteProblems,
} from "./test-suites.js";

/**
 * The CPU budget exported by an outer gate, when it is a positive integer.
 */
function exportedWorkers(): number | undefined {
  const raw = process.env[GATE_CPUS_ENV];
  if (raw === undefined) return undefined;
  const workers = Number(raw);
  return Number.isSafeInteger(workers) && workers > 0 ? workers : undefined;
}

const SLOTS = testSlotCount(process.env);

/**
 * Parallel test workers. The cap is one slot's share of the cores, so a full
 * pool never oversubscribes the host; the gate's exported CPU budget can lower
 * it but never raise it. Also caps at 12: each worker holds a test repo in
 * tmp, so more workers than that exhausts small tmpfs.
 */
const WORKERS = Math.min(
  12,
  workersPerSlot(os.cpus().length, SLOTS),
  exportedWorkers() ?? Number.POSITIVE_INFINITY,
);

/**
 * How long, in milliseconds, a run waits for a host test slot before giving
 * up. This is the shared bound used by both the runner and the raw preload,
 * so concurrent runs wait consistently regardless of how they are started.
 */
const SLOT_WAIT_MS = testSlotWaitMs(process.env);

/**
 * How long, in milliseconds, slot waiting lasts before the waiting line is
 * announced on stderr. Brief contention stays quiet, and a slot-wait
 * timeout's exceeded line stays first on stderr (the kernel keeps the first
 * stderr line as the 126 cause).
 */
const SLOT_WAIT_ANNOUNCE_MS = 10_000;

function isTestFileArg(arg: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(arg);
}

/** A path shown in gate messages, relative to the runner's cwd when possible. */
function displayPath(file: string): string {
  const relative = hostOs().repoPath(path.relative(process.cwd(), file));
  return relative === "" ? path.basename(file) : relative;
}

/**
 * Scratch dir for this run, created only after the slot is acquired (below)
 * and removed on every exit path via `removeScratch()`.
 */
let tmpDir: string | undefined;
let timingsPath = "";
let retryJunitPath = "";

/** Remove the scratch dir if it was created. */
function removeScratch(): void {
  if (tmpDir !== undefined) fs.rmSync(tmpDir, { recursive: true, force: true });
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
const slotRefusalPath = declaredSlotRefusalPath();
const settlementPath = declaredSettlementPath();
const settlementToken = declaredSettlementToken();
const flakes: FlakeRecord[] = [];

/**
 * Files selected by `--suite`, or [] for an unfocused run. The manifest must
 * validate before any test process starts.
 */
function suiteFiles(): string[] {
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
const suiteSelected = suiteFiles();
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
function resolvedDir(dir: string): string {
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
const sweepingPackage =
  selected.length === 0 &&
  resolvedDir(process.cwd()) === resolvedDir(packageDir);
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

let releaseSlot: Awaited<ReturnType<typeof acquireTestSlot>>;
let waitAnnounce: NodeJS.Timeout | undefined;
if (!process.env[TEST_SLOT_HELD_ENV]) {
  try {
    releaseSlot = await acquireTestSlot({
      dir: testSlotDir(process.env),
      slots: SLOTS,
      hostOs: hostOs(),
      timeoutMs: SLOT_WAIT_MS,
      cancelled: () => interrupted !== undefined,
      onWait: () => {
        if (waitAnnounce !== undefined) return;
        waitAnnounce = setTimeout(() => {
          console.error(
            `tests gate: waiting for one of ${SLOTS} host test slots`,
          );
        }, SLOT_WAIT_ANNOUNCE_MS);
      },
    });
  } catch (error) {
    if (error instanceof TestSlotTimeoutError) {
      if (waitAnnounce !== undefined) clearTimeout(waitAnnounce);
      const holderText =
        error.holders.length > 0 ? error.holders.join(", ") : error.message;
      console.error(`tests gate: test slot wait exceeded: ${holderText}`);
      if (slotRefusalPath) recordSlotRefusal(slotRefusalPath, error);
      process.exit(126);
    }
    throw error;
  }
  if (waitAnnounce !== undefined) clearTimeout(waitAnnounce);
  if (releaseSlot === undefined) {
    process.exit(1);
  }
  // Every exit path, including process.exit, frees the slot.
  process.on("exit", releaseSlot);
}
tmpDir = fs.mkdtempSync(path.join(scratchRoot(), "factory-tests-"));
stampScratchOwner(tmpDir);
timingsPath = path.join(tmpDir, "timings.json");
retryJunitPath = path.join(tmpDir, "retry-junit.xml");
if (!declaredJunit) junitPath = path.join(tmpDir, "junit.xml");
const junitRel = displayPath(junitPath);
const retryRel = displayPath(retryJunitPath);
const started = performance.now();
/**
 * Wall-clock bound, in seconds, on the sweep and its retry, which share this
 * one budget. Overridable with `FACTORY_SUITE_TIMEOUT_SEC` (the cached launcher
 * exports the remaining gate deadline there on a larger Windows wall); defaults
 * to 600 only for `--suite` runs, while unfocused runs are unbounded unless set.
 */
const suiteTimeoutSec = positiveSecEnv(
  "FACTORY_SUITE_TIMEOUT_SEC",
  suiteName !== undefined ? 600 : Number.POSITIVE_INFINITY,
);
const suiteDeadlineAt = started + suiteTimeoutSec * 1000;
const runContext: BunRunContext = {
  timingsPath,
  deadlineAt: suiteDeadlineAt,
  signal: abortController.signal,
};

function runBun(argv: string[]): Promise<BunRunResult> {
  // Each run's report must describe that run, not the previous run's.
  fs.rmSync(junitPath, { force: true });
  return runBunTest(runContext, argv, junitPath, true);
}

/** The report the one retry wrote, so a flake that passed no longer reads red. */
async function rerunRed(
  red: readonly string[],
): Promise<{ status: number | null; timedOut: boolean }> {
  fs.rmSync(retryJunitPath, { force: true });
  const result = await runBunTest(
    runContext,
    [`--parallel=${WORKERS}`, ...red],
    retryJunitPath,
    false,
  );
  return {
    status: result.signal === null ? result.code : null,
    timedOut: result.timedOut,
  };
}

try {
  let failed = false;
  for (const argv of runs) {
    if (interrupted) break;
    const result = await runBun(argv);
    if (result.timedOut) {
      reportSuiteDeadline(
        timingsPath,
        suiteTimeoutSec,
        expectedFiles ?? forwarded.filter(isTestFileArg),
      );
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
      const red = failedFiles(sweepReport);
      if (red.length > 0 && interrupted === undefined) {
        console.log(
          `tests gate: run red; re-running ${red.length} failed file(s) once: ${red.join(", ")}`,
        );
        const retryStarted = performance.now();
        const retry = await rerunRed(red);
        if (retry.timedOut) {
          reportSuiteDeadline(
            timingsPath,
            suiteTimeoutSec,
            expectedFiles ?? forwarded.filter(isTestFileArg),
          );
          failed = true;
          break;
        }
        const retryStatus = retry.status;
        const retryWall = (performance.now() - retryStarted) / 1000;
        const retryCheck = checkSuiteReport({
          reportPath: retryJunitPath,
          selected: red,
          ...(suiteName !== undefined ? { requireExecuted: true } : {}),
          base: reportBase,
          label: `retry for ${reportLabel}`,
          reportRel: retryRel,
        });
        if (!retryCheck.ok) {
          console.error(retryCheck.message);
          failed = true;
          break;
        }
        const normalizeCaseFile = (file: string): string =>
          normalizeReportFile(file, reportBase);
        flakes.push(
          ...recoveredFlakes(
            sweepReport,
            retryCheck.report,
            retryWall,
            normalizeCaseFile,
          ),
        );
        // A green retry replaces only its failed files, keeping the sweep's
        // other cases; a still-red file is reported from its retry.
        fs.writeFileSync(
          junitPath,
          mergeJunitReports(
            fs.readFileSync(junitPath, "utf8"),
            fs.readFileSync(retryJunitPath, "utf8"),
            red,
            normalizeCaseFile,
          ),
        );
        if (retryStatus !== 0) {
          failed = true;
          break;
        }
      } else if (interrupted !== undefined || result.code !== 0) {
        // Crash detected: report files in this batch as crashed
        for (const file of argv.filter((a) => a.endsWith(".test.ts"))) {
          console.error(`${file}: worker exit ${result.code ?? result.signal}`);
        }
        failed = true;
        break;
      } else {
        failed = true;
        break;
      }
    }
  }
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
  }
  const report = finalCheck.report;
  const wall = (performance.now() - started) / 1000;
  const slowest = slowestFiles(timingsPath, 5)
    .map(([file, ms]) => `${file} ${(ms / 1000).toFixed(1)}s`)
    .join(", ");
  const shape =
    suiteName !== undefined
      ? `suite ${suiteName}; --parallel=${WORKERS}; slowest: ${slowest}`
      : forwarded.length > 0
        ? `focused; slowest: ${slowest}`
        : `--parallel=${WORKERS}; slowest: ${slowest}`;
  console.error(`tests gate: wall ${wall.toFixed(1)}s (${shape})`);
  if (failed) {
    for (const test of failedTests(report)) {
      console.error(test);
    }
  }
  removeScratch();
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
