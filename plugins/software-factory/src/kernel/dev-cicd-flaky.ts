/**
 * The kernel's recovery for an open dev CI/CD concern when the repo configures
 * no `devPipeline`: re-run the tests the concern names in the raising worktree
 * to confirm them by kind (failing: still red; flaky: green on re-run;
 * too-slow: wall over the suite bound), skip confirmed files, and return
 * `cannot close` for unresolved reds or full-suite slowdowns, which opens
 * an emergency repair task.
 */
import fs from "node:fs";
import path from "node:path";
import { makeLaunchScratchDir } from "../core/launch-scratch.js";
import { hostOs } from "../core/os/index.js";
import type { HostPlatform } from "../core/os/types.js";
import { type ProcessResult, runProcess } from "../core/proc.js";
import {
  concernFallbackIdentity,
  consultIdentities,
  consultSingleIdentity,
  declaredTestsGate,
  fastTestsGate,
  LEDGER_DEDUPED_RECOVERY,
  noFastTestsGate,
  runDeclaredTestsGate,
  targetFileIdentity,
} from "./dev-cicd-ledger.js";
import type { ConcernRecovery, DevPipelineError } from "./dev-cicd-types.js";
import {
  type GateFailureIdentity,
  resolveDevCicdGateName,
} from "./gate-identity-ledger.js";
import { gateTimeoutSec } from "./gate-command.js";
import { resolveGates } from "./infra.js";
import { SUITE_BUDGET_MS } from "./test-runtimes-types.js";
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
function suiteBoundMs(
  gate: GateConfig | undefined,
  platform: HostPlatform,
): number {
  if (!gate) return SUITE_BUDGET_MS;
  return Math.min(SUITE_BUDGET_MS, gateTimeoutSec(gate, platform) * 1000);
}

export function devCicdGateName(
  runtime: KernelRuntime,
  concern: Pick<OpenDevCicdConcern, "summary" | "evidence">,
): string {
  const gates = resolveGates(runtime.store.goalDir, runtime.configs.repo.gates);
  const fallback = fastTestsGate(runtime) ?? declaredTestsGate(runtime);
  return resolveDevCicdGateName(gates, concern, fallback);
}

/**
 * Confirms the concern's named tests in `worktree` according to `concern.kind`
 * and returns the skip+repair outcome, a clean `ok`, or the `cannot close` route.
 * Consults the gate identity ledger first so already-owned failures never
 * re-run or re-route.
 */
export async function recoverCicdConcern(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  worktree: string,
  timeoutSec: number,
  opts: { iteration?: number; platform?: HostPlatform } = {},
): Promise<ConcernRecovery | DevPipelineError> {
  const gate = fastTestsGate(runtime);
  if (!gate && declaredTestsGate(runtime)) return noFastTestsGate(concern.kind);
  const gateName = devCicdGateName(runtime, concern);
  const platform = opts.platform ?? hostOs().platform;
  const boundMs = suiteBoundMs(gate, platform);
  const runnerDir = findRunnerDir(worktree, gate);
  if (runnerDir === undefined) {
    return runDeclaredTestsGate(
      runtime,
      concern,
      worktree,
      boundMs,
      gateName,
      opts,
    );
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
    const preIdentity = concernFallbackIdentity(gateName, concern);
    if (!(await consultSingleIdentity(runtime, preIdentity, opts.iteration))) {
      return LEDGER_DEDUPED_RECOVERY;
    }
    return runFullSuite(
      runtime,
      runnerDir,
      concern.kind,
      timeoutSec,
      boundMs,
      preIdentity,
    );
  }

  const targetByFp = new Map(
    targets.map((target) => {
      const id = targetFileIdentity(
        gateName,
        concern.kind,
        target.worktreePath,
      );
      return [id.fingerprint, { target, id }] as const;
    }),
  );
  const newOrRegressed = await consultIdentities(
    runtime,
    [...targetByFp.values()].map((entry) => entry.id),
    opts.iteration,
  );
  if (newOrRegressed.length === 0) return LEDGER_DEDUPED_RECOVERY;
  const activeTargets = newOrRegressed
    .map((id) => targetByFp.get(id.fingerprint)?.target)
    .filter((t): t is TestTarget => t !== undefined);

  const results: TargetConfirmation[] = [];
  for (const target of activeTargets) {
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
  return summarizeTargets(concern.kind, results, boundMs, gateName);
}

async function runFullSuite(
  runtime: KernelRuntime,
  runnerDir: string,
  kind: CicdConcernKind,
  timeoutSec: number,
  boundMs: number,
  identity: GateFailureIdentity,
): Promise<ConcernRecovery | DevPipelineError> {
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
      outcome: "cannot close",
      summary: `re-ran the full test suite in the raising worktree 1 time(s); still red: ${result.detail}`,
      routedIdentities: [identity],
    };
  }
  if (kind === "too-slow" && result.durationMs > boundMs) {
    return {
      outcome: "cannot close",
      summary: `re-ran the full test suite in the raising worktree: wall ${Math.round(result.durationMs)}ms exceeded suite bound ${boundMs}ms`,
      routedIdentities: [identity],
    };
  }
  return {
    outcome: "ok",
    summary:
      "re-ran the full test suite in the raising worktree: green on attempt 1 of 1",
    resolvedIdentities: [identity],
    ...(kind !== "too-slow" ? { flippedIdentities: [identity] } : {}),
  };
}

async function confirmTarget(
  runtime: KernelRuntime,
  runnerDir: string,
  target: TestTarget,
  kind: CicdConcernKind,
  timeoutSec: number,
  boundMs: number,
): Promise<TargetConfirmation | DevPipelineError> {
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
  gateName: string,
): ConcernRecovery {
  const idOf = (r: TargetConfirmation) =>
    targetFileIdentity(gateName, kind, r.target.worktreePath);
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
    const greens = unconfirmed.filter((r) => r.ok).map(idOf);
    return {
      outcome: "temporary workaround",
      summary: `re-ran ${confirmedLabel} in the raising worktree: ${reason}; skipping ${skipTests.join(", ")} until its repair task merges${unconfirmedNote}`,
      skipTests,
      routedIdentities: confirmed.map(idOf),
      ...(kind === "failing" && greens.length > 0
        ? { resolvedIdentities: greens, flippedIdentities: greens }
        : {}),
    };
  }

  const allLabel = results.map((r) => r.target.runnerPath).join(", ");
  if (kind === "flaky") {
    const detail = results
      .map((r) => r.detail)
      .filter((text) => text.length > 0)
      .join("; ");
    return {
      outcome: "cannot close",
      summary: `re-ran ${allLabel} in the raising worktree ${NAMED_RERUN_ATTEMPTS} time(s); still red: ${detail}`,
      routedIdentities: results.map(idOf),
    };
  }
  if (kind === "failing") {
    return {
      outcome: "ok",
      summary: `re-ran ${allLabel} in the raising worktree: green on re-run; nothing skipped`,
      resolvedIdentities: results.map(idOf),
      flippedIdentities: results.map(idOf),
    };
  }
  const firstRed = results.find((r) => !r.ok);
  if (firstRed) {
    return {
      outcome: "cannot close",
      summary: `re-ran ${allLabel} in the raising worktree: within suite bound (${boundMs}ms) but still red: ${firstRed.detail}`,
      routedIdentities: results.filter((r) => !r.ok).map(idOf),
    };
  }
  return {
    outcome: "ok",
    summary: `re-ran ${allLabel} in the raising worktree: green within suite bound (${boundMs}ms); nothing skipped`,
    resolvedIdentities: results.map(idOf),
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
): Promise<FocusedRun | DevPipelineError> {
  const effectiveTimeoutSec =
    kind === "too-slow"
      ? Math.min(timeoutSec, boundMs / 1000 + SLOW_TIMEOUT_SLACK_SEC)
      : Math.max(timeoutSec, boundMs / 1000 + SLOW_TIMEOUT_SLACK_SEC);
  // A private report keeps the run from writing the gate's declared JUnit path,
  // so the next gate cannot read a report this re-run left behind.
  const tmp = makeLaunchScratchDir("factory-flaky-");
  try {
    const result = await runProcess({
      cmd: ["bun", RUN_TESTS, ...files],
      cwd: runnerDir,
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
        couldNotStart: true,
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
