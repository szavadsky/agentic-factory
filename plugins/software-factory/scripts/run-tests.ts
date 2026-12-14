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
 * Each bun test run is its own process group. A worker that outlives its bun
 * parent is reparented, and with inherited stdio only a group kill reaches it
 * before the retry run contends with it.
 *
 * `--suite <name>` runs the files config/test-suites.json assigns to that
 * suite (see scripts/test-suites.ts), as one parallel run; an unknown name or
 * a manifest that does not partition the test files exits 1 before any test
 * runs. Extra argv after it still forwards. When the gate exports
 * FACTORY_RUN_CONDITIONS_PATH the run writes its worker count and suite there
 * for the kernel's runtime comparison. The final report's case files must
 * equal the selected files after declared skips.
 *
 * Admission: a run that is not nested waits for one of the host's test slots
 * (src/core/test-slots.ts) before it spawns bun, so concurrent runs from any
 * process hold at most `slots` at once; a holder runs at most
 * `floor(cpus / slots)` workers. A nested run (TEST_SLOT_HELD_ENV set by its
 * outer test process) skips admission.
 *
 * Extra argv forwards to `bun test`: a focused run names exact files.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  failedFiles,
  failedTests,
  mergeJunitReports,
  type ParsedJunit,
} from "../src/core/checks/junit.js";
import { hostOs } from "../src/core/os/index.js";
import {
  acquireTestSlot,
  TEST_SLOT_HELD_ENV,
  TEST_SLOT_RUNNER_ENV,
  testSlotCount,
  testSlotDir,
  workersPerSlot,
} from "../src/core/test-slots.js";
import {
  SKIP_EXCEPT_ENV,
  SKIP_TESTS_ENV,
  skippedTestFiles,
} from "../src/kernel/cicd-skip.js";
import { GATE_CPUS_ENV } from "../src/kernel/gates-cpus.js";
import type { GateRunConditions } from "../src/kernel/run-conditions-types.js";
import { checkSuiteReport, normalizeReportFile } from "./suite-report.js";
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
 * The host runs several worktrees' gates at once, and spawn-heavy tests exceed
 * bun's 5s default under that load (observed 5010ms kills while the same files
 * pass alone).
 */
const TEST_TIMEOUT_MS = 20_000;

interface FileTimings {
  version: number;
  files: Record<string, number>;
}

function slowestFiles(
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

function isTestFileArg(arg: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(arg);
}

/** A path shown in gate messages, relative to the runner's cwd when possible. */
function displayPath(file: string): string {
  const relative = hostOs().repoPath(path.relative(process.cwd(), file));
  return relative === "" ? path.basename(file) : relative;
}

/** One test the sweep failed and the retry passed. */
interface FlakeRecord {
  file: string;
  test: string;
  /** Wall seconds of the retry that cleared it. */
  wall: number;
  /** Host 1-minute load average when the retry ended. */
  load: number;
}

/** The sweep-red cases the retry turned green, with the retry's wall and load. */
function recoveredFlakes(
  sweep: ParsedJunit | undefined,
  retry: ParsedJunit | undefined,
  wall: number,
  normalizeFile: (file: string) => string,
): FlakeRecord[] {
  const passed = new Set(
    (retry?.cases ?? []).flatMap((c) =>
      c.status === "pass" && c.file
        ? [`${normalizeFile(c.file)}\0${c.name}`]
        : [],
    ),
  );
  const load = os.loadavg()[0] ?? 0;
  return (sweep?.cases ?? []).flatMap((c) => {
    if (c.status !== "fail" || !c.file) return [];
    const file = normalizeFile(c.file);
    return passed.has(`${file}\0${c.name}`)
      ? [{ file, test: c.name, wall, load }]
      : [];
  });
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-tests-"));
const timingsPath = path.join(tmpDir, "timings.json");
const retryJunitPath = path.join(tmpDir, "retry-junit.xml");
/**
 * Where this run writes its JUnit report. A gate that declares
 * `format: { junit: ... }` passes the absolute path in the environment; the
 * report then stays there for the kernel to read, so the bun gate is read from
 * the same file it wrote. A direct run keeps it in its own temp dir.
 */
const declaredJunit = process.env.FACTORY_JUNIT_PATH;
const junitPath = declaredJunit
  ? path.resolve(declaredJunit)
  : path.join(tmpDir, "junit.xml");
if (declaredJunit) fs.mkdirSync(path.dirname(junitPath), { recursive: true });
const declaredFlakes = process.env.FACTORY_FLAKE_PATH;
const flakePath = declaredFlakes ? path.resolve(declaredFlakes) : undefined;
if (flakePath) {
  fs.mkdirSync(path.dirname(flakePath), { recursive: true });
  // A clean run must not inherit the previous run's record.
  fs.rmSync(flakePath, { force: true });
}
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(1);
  }
  const suite = suites.find((candidate) => candidate.name === suiteName);
  if (suite === undefined) {
    const known = suites.map((candidate) => candidate.name).join(", ");
    console.error(`tests gate: unknown suite ${suiteName}; known: ${known}`);
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}
const rest =
  suiteFlag >= 0
    ? argv.filter((_, i) => i !== suiteFlag && i !== suiteFlag + 1)
    : argv;
const skipped = skippedTestFiles(process.env);
const selected = [...suiteFiles(), ...rest];
const forwarded = omitSkipped(
  selected.length === 0 && skipped.length > 0
    ? listTestFiles(packageDir).map((file) => `./${file}`)
    : selected,
  skipped,
  packageDir,
);
if (forwarded.length === 0 && skipped.length > 0) {
  console.error(
    "tests gate: every selected test file is disabled by the CI/CD skip list; nothing to run",
  );
  // An explicit all-skipped selection writes no report and leaves no stale one.
  fs.rmSync(junitPath, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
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
const junitRel = displayPath(junitPath);
const retryRel = displayPath(retryJunitPath);
const runs: string[][] =
  forwarded.length > 0
    ? [[`--parallel=${WORKERS}`, ...forwarded]]
    : [[`--parallel=${WORKERS}`]];
/** The bun test process group running now, if any. */
let active: ReturnType<typeof spawn> | undefined;
let interrupted: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = signal;
    if (active?.pid !== undefined) hostOs().killGroup(active.pid, signal);
  });
}

const releaseSlot = process.env[TEST_SLOT_HELD_ENV]
  ? undefined
  : await acquireTestSlot({
      dir: testSlotDir(process.env),
      slots: SLOTS,
      hostOs: hostOs(),
      cancelled: () => interrupted !== undefined,
      onWait: () =>
        console.error(
          `tests gate: waiting for one of ${SLOTS} host test slots`,
        ),
    });
if (!process.env[TEST_SLOT_HELD_ENV]) {
  if (releaseSlot === undefined) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(1);
  }
  // Every exit path, including process.exit, frees the slot.
  process.on("exit", releaseSlot);
}
const started = performance.now();

/**
 * The test process's environment. The report variable names this gate's
 * report; a test that spawns another runner must not overwrite it, so the
 * child does not inherit it.
 */
function testEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.FACTORY_JUNIT_PATH;
  delete env.FACTORY_FLAKE_PATH;
  // The skip applied to this run's file list; a nested runner must see the whole suite.
  delete env[SKIP_TESTS_ENV];
  delete env[SKIP_EXCEPT_ENV];
  delete env[TEST_SLOT_HELD_ENV];
  env[TEST_SLOT_RUNNER_ENV] = "1";
  return env;
}

/**
 * SIGKILL the run's group so workers reparented from the exited bun cannot
 * hold the gate open or burn CPU. `killGroup` is best-effort.
 */
function killRemainder(pid: number | undefined): void {
  if (pid === undefined) return;
  hostOs().killGroup(pid, "SIGKILL");
}

function spawnBun(
  argv: string[],
  reportPath: string,
  updateTimings: boolean,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "bun",
      [
        "test",
        ...(updateTimings
          ? ["--timings", timingsPath, "--update-timings"]
          : []),
        "--reporter=junit",
        `--reporter-outfile=${reportPath}`,
        `--timeout=${TEST_TIMEOUT_MS}`,
        ...argv,
      ],
      { stdio: "inherit", env: testEnv(), detached: true },
    );
    active = child;
    child.on("error", (error) => {
      active = undefined;
      reject(error);
    });
    // Kill at exit, not close, because a worker that outlives bun is reparented
    // and nothing else signals it once the run ends.
    child.on("exit", () => killRemainder(child.pid));
    child.on("close", (code, signal) => {
      active = undefined;
      resolve({ code, signal });
    });
  });
}

function runBun(argv: string[]): Promise<RunResult> {
  // Each run's report must describe that run, not the previous run's.
  fs.rmSync(junitPath, { force: true });
  return spawnBun(argv, junitPath, true);
}

/** The report the one retry wrote, so a flake that passed no longer reads red. */
async function rerunRed(red: readonly string[]): Promise<number | null> {
  fs.rmSync(retryJunitPath, { force: true });
  const result = await spawnBun(
    [`--parallel=${WORKERS}`, ...red],
    retryJunitPath,
    false,
  );
  return result.signal === null ? result.code : null;
}

try {
  let failed = false;
  for (const argv of runs) {
    if (interrupted) break;
    const result = await runBun(argv);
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
        const retryStatus = await rerunRed(red);
        const retryWall = (performance.now() - retryStarted) / 1000;
        const retryCheck = checkSuiteReport({
          reportPath: retryJunitPath,
          selected: red,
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
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(failed || interrupted ? 1 : 0);
} catch (error) {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.error(`tests gate: failed to run bun test: ${String(error)}`);
  process.exit(1);
}
