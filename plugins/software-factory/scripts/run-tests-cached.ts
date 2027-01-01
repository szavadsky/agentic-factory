#!/usr/bin/env bun
/**
 * `bun scripts/run-tests-cached.ts --suite <name>`: the uncached runner,
 * `scripts/run-tests.ts --suite <name>`, behind Turborepo. The task's inputs
 * are the suite's own dependency tree (`scripts/suite-inputs.ts`), with the
 * generated per-suite turbo config itself hashed in — so an unchanged tree
 * replays the stored result on any worktree, and an edit outside it leaves
 * the suite cached; turbo never caches a failed run. Files and trees above
 * the package that the suite reads (`TREE_INPUTS`) key it by content. The
 * JUnit report and the runner's
 * conditions sidecar are turbo outputs, restored on a hit; this wrapper
 * copies both to their declared
 * paths on hit and miss, and enforces this invocation's normalized JUnit
 * case-file set against the suite selection after declared skips. The
 * wrapper independently requires every selected file to report its cases and
 * at least one executed case in the run (declared skip/quarantine exclusions
 * removed first, never counted as execution); an empty or wholly disabled
 * selection fails by suite name before turbo, and skipped-only files are
 * listed in the gate result on a miss and on a cache replay alike.
 *
 * A tests-gate admission refusal is neither: turbo rewrites the inner runner's
 * exit code, so the refusal rides its own record file, deleted before the
 * run and read after it ahead of report delivery. The record is never a
 * turbo output, so a hit cannot replay a stale refusal; its detail and
 * holders are printed (each falling back to "none recorded").
 *
 * An unresolved sweep settlement likewise rides its own token-stamped
 * record, never a turbo output, read after the run whether or not a report
 * exists; a fresh report is delivered first so any underlying red survives,
 * then the run exits 126 as infra. A turbo that never spawned is infra from
 * runProcess's spawnFailed evidence, never a missing-report red.
 *
 * Initialization failures (imports, turbo resolution, suite selection
 * loading, scratch/config/cache setup) are infrastructure under the
 * exit-126 guard, so exit 1 is reserved for verdicts on executed cases.
 *
 * Cache dir: TURBO_CACHE_DIR, default ~/.cache/factory/turbo.
 *
 * A run budget handed down by the kernel rides turbo's loose env unchanged
 * to the inner runner, unhashed so it never keys the cache. A gate deadline
 * exported as FACTORY_GATE_DEADLINE_AT_MS (epoch ms) without such a budget
 * is still translated here — and only here — into the inner runner's
 * FACTORY_SUITE_TIMEOUT_SEC as the legacy cap: remaining seconds capped by
 * a tighter exported suite timeout. With neither a handed-down budget nor a
 * usable deadline the environment is untouched and the runner's defaults
 * apply.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../src/core/fs-retry.js";
import type { GateRunConditions } from "../src/kernel/run-conditions-types.js";

const packageDir = path.resolve(import.meta.dir, "..");
const WORK_DIR = ".cache/suite";

// Exit 126, the shell's cannot-execute code: the launcher failed to start
// or configure the run, so no tests ran. Callers distinguish 126 from a
// test red (exit 1), treating it as a launcher/infrastructure failure
// rather than a failing suite.
function fail(message: string): never {
  console.error(`tests cache: ${message}`);
  process.exit(126);
}

function thrownMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failInitialization(phase: string, error: unknown): never {
  fail(
    `initialization failed (infra) during ${phase}: ${thrownMessage(error)}`,
  );
}

function guardInitialization<T>(phase: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    failInitialization(phase, error);
  }
}

// Non-builtin dependencies must load this way: a static import throwing at
// load exits 1 before launcher code can report it as infrastructure (126).
async function importDependency<T>(
  specifier: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    failInitialization(`import of ${specifier}`, error);
  }
}

const { hostOs } = await importDependency(
  "../src/core/os/index.js",
  () => import("../src/core/os/index.js"),
);
const { runProcess } = await importDependency(
  "../src/core/proc.js",
  () => import("../src/core/proc.js"),
);
const { errorMessage } = await importDependency(
  "../src/core/text.js",
  () => import("../src/core/text.js"),
);
const { skippedTestFiles } = await importDependency(
  "../src/kernel/cicd-skip.js",
  () => import("../src/kernel/cicd-skip.js"),
);
const { GATE_DEADLINE_ENV } = await importDependency(
  "../src/kernel/gates-deadline.js",
  () => import("../src/kernel/gates-deadline.js"),
);
const { RUN_BUDGET_ENV, RUN_TIMEOUT_EXIT_CODE } = await importDependency(
  "../src/core/run-budget.js",
  () => import("../src/core/run-budget.js"),
);
const { TIMING_CONCERNS_PATH_ENV } = await importDependency(
  "../src/core/test-durations.js",
  () => import("../src/core/test-durations.js"),
);
const {
  cacheState,
  gateRefusalRecord,
  reportedWorkers,
  resolveSuite,
  settlementFailureMessage,
  suiteTaskConfig,
  suiteTimeoutSecFromGateDeadline,
  treeInputsKey,
} = await importDependency(
  "./run-tests-cached-core.js",
  () => import("./run-tests-cached-core.js"),
);
const { loadQuarantine, quarantinedFiles } = await importDependency(
  "./test-quarantine.js",
  () => import("./test-quarantine.js"),
);
const { treeFile } = await importDependency(
  "./tree-file.js",
  () => import("./tree-file.js"),
);
const { suiteDependencies } = await importDependency(
  "./suite-inputs.js",
  () => import("./suite-inputs.js"),
);
const { cacheDir, purgeStaleEntries } = await importDependency(
  "./turbo-cache.js",
  () => import("./turbo-cache.js"),
);

const argv = process.argv.slice(2);
if (argv.length !== 2 || argv[0] !== "--suite" || argv[1]?.startsWith("--")) {
  fail("usage: run-tests-cached.ts --suite <name>");
}
const suiteName = argv[1] as string;

const turbo = guardInitialization("resolving the turbo binary", () =>
  hostOs().packageBinary(
    path.join(packageDir, "node_modules", ".bin"),
    "turbo",
  ),
);
if (turbo === undefined) fail("turbo is not installed; run bun install");

const { listTestFiles, loadSuites, suiteProblems } = await importDependency(
  "../src/core/test-suites.js",
  () => import("../src/core/test-suites.js"),
);
const { deliverSuiteReport, formatSkippedOnlyFiles, selectedSuiteFiles } =
  await importDependency(
    "./suite-report.js",
    () => import("./suite-report.js"),
  );
const { parseGateRunConditions } = await importDependency(
  "../src/kernel/run-conditions.js",
  () => import("../src/kernel/run-conditions.js"),
);

const { skipKey, treeKey, inputs, selectedFiles, allSkipped } =
  guardInitialization("loading the suite selection", () => {
    const suites = loadSuites(packageDir);
    const problems = suiteProblems(suites, listTestFiles(packageDir));
    if (problems.length > 0) fail(problems.join("\n"));
    const resolved = resolveSuite(suites, suiteName);
    if ("error" in resolved) fail(resolved.error);
    const suite = resolved.suite;

    // The skip and quarantine lists' contents, not their paths, key the cache: a
    // changed omission set must miss, and the suite's expected file set excludes
    // what those lists disable.
    const skipped = skippedTestFiles(process.env);
    const platform = hostOs().platform;
    const quarantined = quarantinedFiles(loadQuarantine(packageDir), platform);
    const skipKey = JSON.stringify({
      skipped: [...skipped].sort(),
      quarantined: [...quarantined].sort(),
    });
    const selectedFiles = selectedSuiteFiles(
      suite.files,
      [...skipped, ...quarantined],
      packageDir,
    );
    const allSkipped =
      (skipped.length > 0 || quarantined.length > 0) &&
      suite.files.length > 0 &&
      selectedFiles.length === 0;

    if (suite.files.length === 0 || allSkipped) {
      // Fail before turbo: nothing executed, so no discovery, no cached green
      // entry and no stale declared report may stand in for this run.
      for (const declared of [
        process.env.FACTORY_JUNIT_PATH,
        process.env.FACTORY_RUN_CONDITIONS_PATH,
        process.env.FACTORY_FLAKE_PATH,
        process.env[TIMING_CONCERNS_PATH_ENV],
      ]) {
        if (declared) removeFileSync(path.resolve(declared));
      }
      removeFileSync(path.join(packageDir, WORK_DIR, `${suiteName}.xml`));
      console.error(
        suite.files.length === 0
          ? `tests gate: suite ${suiteName}: empty suite; no test files selected, nothing to run`
          : `tests gate: suite ${suiteName}: every selected test file is disabled by the CI/CD skip list or quarantined on ${platform}; no executed cases`,
      );
      process.exit(1);
    }
    const dependencies = suiteDependencies(packageDir, suite.files);
    return {
      skipKey,
      treeKey: treeInputsKey(treeFile, dependencies.treeInputs),
      inputs: dependencies.inputs,
      selectedFiles,
      allSkipped,
    };
  });

const workDir = path.join(packageDir, WORK_DIR);
const config = path.join(workDir, `${suiteName}.turbo.json`);
const junitRel = `${WORK_DIR}/${suiteName}.xml`;
const junit = path.join(packageDir, junitRel);
const conditions = path.join(
  packageDir,
  `${WORK_DIR}/${suiteName}.conditions.json`,
);
// The gate-refusal and settlement records are deliberately not turbo outputs.
const gateRefusalRel = `${WORK_DIR}/${suiteName}.gate-refusal.json`;
const gateRefusal = path.join(packageDir, gateRefusalRel);
const settlement = path.join(
  packageDir,
  `${WORK_DIR}/${suiteName}.settlement.json`,
);
const settlementToken = randomUUID();

/** Whether the refusal record carries this invocation's token (a lease lost mid-run). */
function recordsThisRun(record: string): boolean {
  try {
    return (
      gateRefusalRecord(fs.readFileSync(record, "utf8"))?.token ===
      settlementToken
    );
  } catch {
    return false;
  }
}

function removeSuiteScratch(): void {
  for (const file of [config, junit, conditions, gateRefusal, settlement]) {
    try {
      removeFileSync(file);
    } catch (error) {
      console.error(
        `tests cache: could not remove ${file}: ${errorMessage(error)}`,
      );
    }
  }
  for (const dir of [workDir, path.dirname(workDir)]) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") break;
      console.error(
        `tests cache: could not remove ${dir}: ${errorMessage(error)}`,
      );
      break;
    }
  }
}

const abortController = new AbortController();
let interrupted: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = signal;
    abortController.abort();
    removeSuiteScratch();
  });
}

let exitCode: number | undefined;
try {
  let cache: string;
  let declaredJunitPath: string | undefined;
  let declaredConditionsPath: string | undefined;
  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      config,
      JSON.stringify(suiteTaskConfig(WORK_DIR, suiteName, inputs), null, 2),
    );
    // A report, conditions, gate-refusal or settlement record from an earlier
    // run must not pass for this one's.
    removeFileSync(junit);
    removeFileSync(conditions);
    removeFileSync(gateRefusal);
    removeFileSync(settlement);

    cache = cacheDir();
    fs.mkdirSync(cache, { recursive: true });
    purgeStaleEntries(cache);

    const declaredJunit = process.env.FACTORY_JUNIT_PATH;
    const declaredConditions = process.env.FACTORY_RUN_CONDITIONS_PATH;
    const declaredFlakes = process.env.FACTORY_FLAKE_PATH;
    const declaredTimingConcerns = process.env[TIMING_CONCERNS_PATH_ENV];
    declaredJunitPath = declaredJunit ? path.resolve(declaredJunit) : undefined;
    declaredConditionsPath = declaredConditions
      ? path.resolve(declaredConditions)
      : undefined;
    // A hit runs no tests, so it must not inherit the previous run's records.
    if (declaredFlakes) removeFileSync(path.resolve(declaredFlakes));
    if (declaredTimingConcerns)
      removeFileSync(path.resolve(declaredTimingConcerns));
    if (declaredJunitPath) removeFileSync(declaredJunitPath);
    if (declaredConditionsPath) removeFileSync(declaredConditionsPath);
  } catch (error) {
    throw new Error(
      `initialization failed (infra) during setting up scratch and cache directories: ${thrownMessage(error)}`,
    );
  }
  // No outer timeout here — the inner runner's tests-gate wait and suite deadlines
  // bound the work, with the gate's own timeout as the outer bound.
  const gateDeadlineSuiteTimeoutSec = process.env[RUN_BUDGET_ENV]?.trim()
    ? undefined
    : suiteTimeoutSecFromGateDeadline(
        process.env[GATE_DEADLINE_ENV],
        process.env.FACTORY_SUITE_TIMEOUT_SEC,
        Date.now(),
      );
  const run = await runProcess({
    cmd: [
      turbo,
      "run",
      "suite",
      "--root-turbo-json",
      config,
      "--cache-dir",
      cache,
      "--env-mode=loose",
      "--ui=stream",
      "--log-prefix=none",
    ],
    cwd: packageDir,
    env: {
      FACTORY_SUITE: suiteName,
      FACTORY_SKIP_KEY: skipKey,
      FACTORY_TREE_KEY: treeKey,
      FACTORY_JUNIT_PATH: junit,
      FACTORY_RUN_CONDITIONS_PATH: conditions,
      FACTORY_TESTS_GATE_REFUSAL_PATH: gateRefusal,
      FACTORY_SETTLEMENT_PATH: settlement,
      FACTORY_SETTLEMENT_TOKEN: settlementToken,
      ...(gateDeadlineSuiteTimeoutSec !== undefined
        ? {
            // Positive because the runner treats a non-positive budget as
            // unset; an already-passed deadline must expire at once instead
            // of falling back to its default.
            FACTORY_SUITE_TIMEOUT_SEC: String(
              Math.max(gateDeadlineSuiteTimeoutSec, 0.001),
            ),
          }
        : {}),
      TURBO_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
    maxOutputBytes: 64 * 1024 * 1024,
    signal: abortController.signal,
    onOutput: (stream, chunk) => {
      (stream === "stderr" ? process.stderr : process.stdout).write(chunk);
    },
  });

  const output = `${run.stdout}${run.stderr}`;
  const cacheOutcome = cacheState(output);
  function infraFail(message: string): never {
    throw new Error(message);
  }
  if (interrupted) exitCode = interrupted === "SIGINT" ? 130 : 143;
  else if (run.spawnFailed !== undefined) {
    infraFail(`turbo could not be started (infra): ${run.spawnFailed}`);
  } else if (
    run.code !== 0 &&
    fs.existsSync(gateRefusal) &&
    // Beside a report only this run's own record counts: a test can forge one.
    (!fs.existsSync(junit) || recordsThisRun(gateRefusal))
  ) {
    let gateRefusalText: string;
    try {
      gateRefusalText = fs.readFileSync(gateRefusal, "utf8");
    } catch (error) {
      infraFail(
        `gate refusal record unreadable (infra): ${errorMessage(error)}`,
      );
    }
    const refusal = gateRefusalRecord(gateRefusalText);
    if (refusal === undefined) {
      infraFail(`gate refusal record unreadable: ${gateRefusalRel}`);
    }
    const detailText = refusal.detail ?? "none recorded";
    const holderText =
      refusal.holders.length > 0 ? refusal.holders.join(", ") : "none recorded";
    console.error(
      `tests gate: suite ${suiteName}: tests-gate lease refusal (infra): ${detailText}${refusal.holders.length > 0 ? `; ${holderText}` : ""}`,
    );
    exitCode = 126;
  } else if (run.code !== 0 && fs.existsSync(settlement)) {
    let settlementText: string | undefined;
    try {
      settlementText = fs.readFileSync(settlement, "utf8");
    } catch {
      settlementText = undefined;
    }
    const message =
      settlementText === undefined
        ? undefined
        : settlementFailureMessage(settlementText, settlementToken);
    if (message) {
      if (
        declaredJunitPath &&
        declaredJunitPath !== junit &&
        fs.existsSync(junit)
      ) {
        try {
          fs.mkdirSync(path.dirname(declaredJunitPath), { recursive: true });
          fs.copyFileSync(junit, declaredJunitPath);
        } catch (error) {
          console.error(
            `tests cache: could not copy JUnit report to declared path (infra): ${errorMessage(error)}`,
          );
        }
      }
      console.error(
        `tests gate: suite ${suiteName}: sweep settlement unresolved (infra): ${message}`,
      );
      exitCode = 126;
    }
  }
  if (exitCode === undefined) {
    if (
      run.code === 126 ||
      run.code === 127 ||
      run.code === RUN_TIMEOUT_EXIT_CODE
    ) {
      exitCode = run.code;
    } else {
      if (declaredConditionsPath) {
        let workers = reportedWorkers(output);
        if (fs.existsSync(conditions)) {
          try {
            const recorded = parseGateRunConditions(
              fs.readFileSync(conditions, "utf8"),
            );
            workers = recorded.workers;
          } catch (error) {
            infraFail(`run conditions unreadable: ${errorMessage(error)}`);
          }
        }
        const recorded: GateRunConditions = {
          cache: cacheOutcome,
          workers,
          suite: suiteName,
        };
        try {
          fs.mkdirSync(path.dirname(declaredConditionsPath), {
            recursive: true,
          });
          fs.writeFileSync(
            declaredConditionsPath,
            `${JSON.stringify(recorded)}\n`,
          );
        } catch (error) {
          infraFail(
            `run conditions unwritable (infra): ${errorMessage(error)}`,
          );
        }
      }

      const verdict = deliverSuiteReport({
        reportPath: junit,
        ...(declaredJunitPath ? { declaredPath: declaredJunitPath } : {}),
        selected: selectedFiles,
        base: packageDir,
        label: `suite ${suiteName}`,
        reportRel: junitRel,
        allSkipped,
        requireExecuted: true,
      });
      if (verdict.status === "failed") {
        console.error(verdict.message);
        exitCode = 1;
      } else if (verdict.status === "skipped") {
        console.error(
          `tests gate: suite ${suiteName}: all selected files are disabled by the CI/CD skip list or quarantined; no executed cases, no report written`,
        );
        exitCode = 1;
      } else {
        if (verdict.skippedOnly) {
          const line = formatSkippedOnlyFiles(
            `suite ${suiteName}`,
            verdict.skippedOnly,
          );
          if (!output.includes(line)) console.error(line);
        }
        exitCode = run.code ?? 1;
      }
    }
  }
} catch (error) {
  console.error(`tests cache: ${thrownMessage(error)}`);
  exitCode = 126;
} finally {
  removeSuiteScratch();
}
process.exit(exitCode ?? 1);
