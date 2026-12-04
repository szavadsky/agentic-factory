/**
 * The kernel's recovery for an open dev CI/CD concern when the repo configures
 * no `devPipeline`: re-run the tests the concern names in the raising worktree
 * to confirm them by kind (failing: still red; flaky: green on re-run;
 * too-slow: wall over the suite bound), skip confirmed files, and route
 * unresolved reds or full-suite slowdowns to the architect.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckResult } from "../core/checks/types.js";
import { type ProcessResult, runProcess } from "../core/proc.js";
import type { ConcernRecovery } from "./dev-cicd-types.js";
import { isAdvisoryCheck, isInfraCheck, runGates } from "./gates.js";
import { resolveGates } from "./infra.js";
import { fastGates } from "./slow-fast.js";
import { GATE_WALL_MS_DETAIL, SUITE_BUDGET_MS } from "./test-runtimes-types.js";
import type { GateConfig, KernelRuntime, OpenDevCicdConcern } from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

/** Re-runs of a named flaky file before its red is judged real. */
const NAMED_RERUN_ATTEMPTS = 2;
/** Tests gate runner, relative to its package dir or the worktree root. */
const RUN_TESTS = path.join("scripts", "run-tests.ts");
/** A test file path as agents name it in a concern or pipeline summary. */
const TEST_FILE = /[A-Za-z0-9_./@-]+\.test\.[cm]?[jt]sx?/g;
/** Characters of a red run's tail kept in the record summary. */
const DETAIL_CHARS = 600;
/** Extra slack above a suite bound before killing a slow-test confirmation run. */
const SLOW_TIMEOUT_SLACK_SEC = 0.5;

interface TestTarget {
  worktreePath: string;
  runnerPath: string;
}

interface FocusedRun {
  ok: boolean;
  durationMs: number;
  detail: string;
}

interface TargetConfirmation {
  target: TestTarget;
  confirmed: boolean;
  attempts: number;
  ok: boolean;
  detail: string;
}

interface KindPolicy {
  attempts: number;
  isConfirmed: (run: FocusedRun, boundMs: number) => boolean;
}

function confirmPolicy(kind: CicdConcernKind): KindPolicy {
  switch (kind) {
    case "flaky":
      return {
        attempts: NAMED_RERUN_ATTEMPTS,
        isConfirmed: (run) => run.ok,
      };
    case "failing":
      return {
        attempts: 1,
        isConfirmed: (run) => !run.ok,
      };
    case "too-slow":
      return {
        attempts: 1,
        isConfirmed: (run, boundMs) => run.durationMs > boundMs,
      };
  }
}

function resolveWorktreeTestFile(
  candidate: string,
  worktree: string,
): string | undefined {
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(worktree, candidate);
  const relative = path.relative(worktree, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    return undefined;
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile())
    return undefined;
  return relative.split(path.sep).join("/");
}

/**
 * Existing worktree-relative test files mentioned in `texts` or `explicitPaths`,
 * in first-seen order. Missing files and paths outside `worktree` are ignored.
 */
export function worktreeTestFiles(
  texts: readonly string[],
  worktree: string,
  explicitPaths: readonly string[] = [],
): string[] {
  const files = new Set<string>();
  const addIfPresent = (candidate: string) => {
    const resolved = resolveWorktreeTestFile(candidate, worktree);
    if (resolved) files.add(resolved);
  };
  for (const text of texts) {
    for (const match of text.matchAll(TEST_FILE)) {
      addIfPresent(match[0]);
    }
  }
  for (const candidate of explicitPaths) {
    addIfPresent(candidate);
  }
  return [...files];
}

/**
 * Test files the concern names, worktree-relative, in first-seen order. A named
 * file that is absent from this worktree is ignored: a stale path cannot be
 * re-run and the full suite remains the honest fallback.
 */
export function namedTestFiles(
  concern: OpenDevCicdConcern,
  worktree: string,
): string[] {
  return worktreeTestFiles([concern.summary, concern.evidence ?? ""], worktree);
}

/**
 * The directory whose `scripts/run-tests.ts` runs this repo's tests: a
 * directory the declared tests gate's command names (its package), else the
 * worktree root. Undefined when neither carries the runner.
 */
function findRunnerDir(
  worktree: string,
  gate: GateConfig | undefined,
): string | undefined {
  const candidates = (gate?.command.split(/\s+/) ?? []).map((token) =>
    path.resolve(worktree, token),
  );
  candidates.push(worktree);
  return candidates.find((dir) => {
    const relative = path.relative(worktree, dir);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
    return fs.existsSync(path.join(dir, RUN_TESTS));
  });
}

/** Wall budget in milliseconds: the declared tests gate's bound capped at SUITE_BUDGET_MS. */
function suiteBoundMs(gate: GateConfig | undefined): number {
  const wall = gate?.timeoutSec;
  if (typeof wall === "number" && Number.isFinite(wall) && wall > 0) {
    return Math.min(SUITE_BUDGET_MS, wall * 1000);
  }
  return SUITE_BUDGET_MS;
}

function checkWallMs(check: CheckResult | undefined): number | undefined {
  const details = check?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as Record<string, unknown>)[GATE_WALL_MS_DETAIL];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

/**
 * Confirms the concern's named tests in `worktree` according to `concern.kind`
 * and returns the skip+repair outcome, a clean `ok`, or the architect route.
 */
export async function recoverCicdConcern(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  worktree: string,
  timeoutSec: number,
): Promise<ConcernRecovery | { error: string }> {
  const gate = fastTestsGate(runtime);
  if (!gate && declaredTestsGate(runtime)) return noFastTestsGate(concern.kind);
  const boundMs = suiteBoundMs(gate);
  const runnerDir = findRunnerDir(worktree, gate);
  if (runnerDir === undefined) {
    return runDeclaredTestsGate(runtime, concern, worktree, boundMs);
  }
  const named = namedTestFiles(concern, worktree);
  const targets: TestTarget[] = named
    .map((worktreePath) => ({
      worktreePath,
      runnerPath: path
        .relative(runnerDir, path.join(worktree, worktreePath))
        .split(path.sep)
        .join("/"),
    }))
    .filter((target) => !target.runnerPath.startsWith(".."));

  if (targets.length === 0) {
    return runFullSuite(runtime, runnerDir, concern.kind, timeoutSec, boundMs);
  }

  const results: TargetConfirmation[] = [];
  for (const target of targets) {
    const confirmation = await confirmTarget(
      runtime,
      runnerDir,
      target,
      concern.kind,
      timeoutSec,
      boundMs,
    );
    if ("error" in confirmation) return confirmation;
    results.push(confirmation);
  }
  return summarizeTargets(concern.kind, results, boundMs);
}

async function runFullSuite(
  runtime: KernelRuntime,
  runnerDir: string,
  kind: CicdConcernKind,
  timeoutSec: number,
  boundMs: number,
): Promise<ConcernRecovery | { error: string }> {
  const result = await runFocusedTests(
    runtime,
    runnerDir,
    [],
    timeoutSec,
    kind,
    boundMs,
  );
  if ("error" in result) return result;
  if (!result.ok) {
    return {
      outcome: "architect design needed",
      summary: `re-ran the full test suite in the raising worktree 1 time(s); still red: ${result.detail}`,
    };
  }
  if (kind === "too-slow" && result.durationMs > boundMs) {
    return {
      outcome: "architect design needed",
      summary: `re-ran the full test suite in the raising worktree: wall ${Math.round(result.durationMs)}ms exceeded suite bound ${boundMs}ms`,
    };
  }
  return {
    outcome: "ok",
    summary:
      "re-ran the full test suite in the raising worktree: green on attempt 1 of 1",
  };
}

async function confirmTarget(
  runtime: KernelRuntime,
  runnerDir: string,
  target: TestTarget,
  kind: CicdConcernKind,
  timeoutSec: number,
  boundMs: number,
): Promise<TargetConfirmation | { error: string }> {
  const policy = confirmPolicy(kind);
  let last: FocusedRun | undefined;
  let attempts = 0;
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    attempts = attempt;
    const result = await runFocusedTests(
      runtime,
      runnerDir,
      [target.runnerPath],
      timeoutSec,
      kind,
      boundMs,
    );
    if ("error" in result) return result;
    last = result;
    if (policy.isConfirmed(result, boundMs)) {
      return {
        target,
        confirmed: true,
        attempts,
        ok: result.ok,
        detail: result.detail,
      };
    }
  }
  return {
    target,
    confirmed: false,
    attempts,
    ok: last?.ok ?? false,
    detail: last?.detail ?? "",
  };
}

function summarizeTargets(
  kind: CicdConcernKind,
  results: readonly TargetConfirmation[],
  boundMs: number,
): ConcernRecovery {
  const confirmed = results.filter((r) => r.confirmed);
  const unconfirmed = results.filter((r) => !r.confirmed);
  if (confirmed.length > 0) {
    const skipTests = confirmed.map((r) => r.target.worktreePath);
    const confirmedLabel = confirmed.map((r) => r.target.runnerPath).join(", ");
    const unconfirmedNote =
      unconfirmed.length > 0
        ? `; unconfirmed: ${unconfirmed.map((r) => r.target.runnerPath).join(", ")}`
        : "";
    const reason =
      kind === "flaky"
        ? `green on attempt ${confirmed[0]!.attempts} of ${NAMED_RERUN_ATTEMPTS}`
        : kind === "failing"
          ? "still red"
          : `wall over suite bound (${boundMs}ms)`;
    return {
      outcome: "temporary workaround",
      summary: `re-ran ${confirmedLabel} in the raising worktree: ${reason}; skipping ${skipTests.join(", ")} until its repair task merges${unconfirmedNote}`,
      skipTests,
    };
  }

  const allLabel = results.map((r) => r.target.runnerPath).join(", ");
  if (kind === "flaky") {
    const detail = results
      .map((r) => r.detail)
      .filter((text) => text.length > 0)
      .join("; ");
    return {
      outcome: "architect design needed",
      summary: `re-ran ${allLabel} in the raising worktree ${NAMED_RERUN_ATTEMPTS} time(s); still red: ${detail}`,
    };
  }
  if (kind === "failing") {
    return {
      outcome: "ok",
      summary: `re-ran ${allLabel} in the raising worktree: green on re-run; nothing skipped`,
    };
  }
  const firstRed = results.find((r) => !r.ok);
  if (firstRed) {
    return {
      outcome: "architect design needed",
      summary: `re-ran ${allLabel} in the raising worktree: within suite bound (${boundMs}ms) but still red: ${firstRed.detail}`,
    };
  }
  return {
    outcome: "ok",
    summary: `re-ran ${allLabel} in the raising worktree: green within suite bound (${boundMs}ms); nothing skipped`,
  };
}

/** One `scripts/run-tests.ts` run in `runnerDir`; the report goes to a private temp path. */
async function runFocusedTests(
  runtime: KernelRuntime,
  runnerDir: string,
  files: readonly string[],
  timeoutSec: number,
  kind: CicdConcernKind,
  boundMs: number,
): Promise<FocusedRun | { error: string }> {
  const effectiveTimeoutSec =
    kind === "too-slow"
      ? Math.min(timeoutSec, boundMs / 1000 + SLOW_TIMEOUT_SLACK_SEC)
      : timeoutSec;
  // A private report keeps the run from writing the gate's declared JUnit path,
  // so the next gate cannot read a report this re-run left behind.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-flaky-"));
  try {
    const result = await runProcess({
      cmd: ["bun", RUN_TESTS, ...files],
      cwd: runnerDir,
      envAllowlist: runtime.configs.run.envAllowlist,
      env: { FACTORY_JUNIT_PATH: path.join(tmp, "junit.xml") },
      timeoutSec: effectiveTimeoutSec,
    });
    if (result.aborted) return { error: `${kind} concern re-run was aborted` };
    if (result.timedOut) {
      if (kind === "too-slow" && result.durationMs > boundMs) {
        return {
          ok: false,
          durationMs: result.durationMs,
          detail: `exceeded suite bound (${boundMs}ms)`,
        };
      }
      return {
        error: `${kind} concern re-run timed out after ${effectiveTimeoutSec}s`,
      };
    }
    if (result.code === 0) {
      return { ok: true, durationMs: result.durationMs, detail: "" };
    }
    return {
      ok: false,
      durationMs: result.durationMs,
      detail: failureDetail(result),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The last few non-empty output lines, capped for the record summary. */
function failureDetail(result: ProcessResult): string {
  const text =
    result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const detail = lines.slice(-4).join(" | ");
  return detail.length > DETAIL_CHARS
    ? `${detail.slice(0, DETAIL_CHARS)}…`
    : detail;
}

/** The repo's declared tests gate, unscoped, for a worktree without the runner. */
async function runDeclaredTestsGate(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  worktree: string,
  boundMs: number,
): Promise<ConcernRecovery | { error: string }> {
  const gate = fastTestsGate(runtime);
  if (!gate) {
    return declaredTestsGate(runtime)
      ? noFastTestsGate(concern.kind)
      : {
          error: `repo declares no tests gate to re-run the ${concern.kind} CI/CD concern; add a gate with id "tests" or a JUnit report`,
        };
  }
  const startedAt = performance.now();
  const checks = await runGates(runtime, worktree, {
    only: new Set([gate.id]),
  });
  const elapsedMs = performance.now() - startedAt;
  const infra = checks.find((check) => !check.ok && isInfraCheck(check));
  if (infra)
    return { error: `tests gate "${gate.id}" could not run: ${infra.summary}` };
  const red = checks.filter((check) => !check.ok);
  if (red.length === 0) {
    const wallMs = checkWallMs(checks[0]) ?? elapsedMs;
    if (concern.kind === "too-slow" && wallMs > boundMs) {
      return {
        outcome: "architect design needed",
        summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: wall ${Math.round(wallMs)}ms exceeded suite bound ${boundMs}ms`,
      };
    }
    return {
      outcome: "ok",
      summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: green`,
    };
  }
  return {
    outcome: "architect design needed",
    summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: still red (${red
      .map((check) =>
        isAdvisoryCheck(check) ? `${check.name}, advisory` : check.name,
      )
      .join("; ")})`,
  };
}

/** The declared tests gate in the fast tier; a slow-tier gate never runs here. */
function fastTestsGate(runtime: KernelRuntime): GateConfig | undefined {
  return testsGate(
    fastGates(resolveGates(runtime.store.goalDir, runtime.configs.repo.gates)),
  );
}

/** The declared tests gate in any tier. */
function declaredTestsGate(runtime: KernelRuntime): GateConfig | undefined {
  return testsGate(
    resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
  );
}

function noFastTestsGate(kind: CicdConcernKind): { error: string } {
  return {
    error: `repo declares no fast tests gate to re-run the ${kind} CI/CD concern; its tests gate is slow-tier`,
  };
}

/** The gate id this repo uses for its suite, else its single JUnit owner. */
function testsGate(gates: readonly GateConfig[]): GateConfig | undefined {
  const named = gates.find((gate) => gate.id === "tests" || gate.id === "test");
  if (named) return named;
  const junit = gates.filter((gate) => gate.format?.junit !== undefined);
  return junit.length === 1 ? junit[0] : undefined;
}
