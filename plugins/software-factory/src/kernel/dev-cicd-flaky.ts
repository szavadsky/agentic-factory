/**
 * The kernel's recovery for an open `kind: flaky` concern when the repo
 * configures no `devPipeline`: re-run the tests the concern names in the
 * raising worktree, bounded, and close the concern when they pass. A red after
 * the bound is a real red, so the record routes it to the architect's repair
 * consult instead of an infra stop.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ProcessResult, runProcess } from "../core/proc.js";
import type { FlakyRecovery } from "./dev-cicd-types.js";
import { isAdvisoryCheck, isInfraCheck, runGates } from "./gates.js";
import { resolveGates } from "./infra.js";
import { fastGates } from "./slow-fast.js";
import type { GateConfig, KernelRuntime, OpenDevCicdConcern } from "./types.js";

/** Re-runs of the named files before the red is judged real. */
const NAMED_RERUN_ATTEMPTS = 2;
/** Tests gate runner, relative to its package dir or the worktree root. */
const RUN_TESTS = path.join("scripts", "run-tests.ts");
/** A test file path as agents name it in a concern summary or evidence. */
const TEST_FILE = /[A-Za-z0-9_./@-]+\.test\.[cm]?[jt]sx?/g;
/** Characters of a red run's tail kept in the record summary. */
const DETAIL_CHARS = 600;

/**
 * Test files the concern names, worktree-relative, in first-seen order. A named
 * file that is absent from this worktree is ignored: a stale path cannot be
 * re-run and the full suite remains the honest fallback.
 */
export function namedTestFiles(
  concern: OpenDevCicdConcern,
  worktree: string,
): string[] {
  const text = `${concern.summary}\n${concern.evidence ?? ""}`;
  const files = new Set<string>();
  for (const match of text.matchAll(TEST_FILE)) {
    const absolute = path.isAbsolute(match[0])
      ? path.resolve(match[0])
      : path.resolve(worktree, match[0]);
    const relative = path.relative(worktree, absolute);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      continue;
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    files.add(relative.split(path.sep).join("/"));
  }
  return [...files];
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

/**
 * Re-runs the concern's tests in `worktree`. Named files get the bounded
 * focused re-runs in the runner's directory; no named file runs the full suite
 * there. A worktree without the runner
 * runs the repo's declared tests gate once. Returns the outcome that closes the
 * concern, or an error when the re-run could not judge the tree.
 */
export async function recoverFlakyConcern(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  worktree: string,
  timeoutSec: number,
): Promise<FlakyRecovery | { error: string }> {
  const gate = fastTestsGate(runtime);
  if (!gate && declaredTestsGate(runtime)) return noFastTestsGate();
  const runnerDir = findRunnerDir(worktree, gate);
  if (runnerDir === undefined) return runDeclaredTestsGate(runtime, worktree);
  const named = namedTestFiles(concern, worktree);
  const files = named
    .map((file) => path.relative(runnerDir, path.join(worktree, file)))
    .filter((file) => !file.startsWith(".."))
    .map((file) => file.split(path.sep).join("/"));
  const attempts = files.length > 0 ? NAMED_RERUN_ATTEMPTS : 1;
  const scope = files.length > 0 ? files.join(", ") : "the full test suite";
  let detail = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await runFocusedTests(runtime, runnerDir, files, timeoutSec);
    if ("error" in result) return result;
    if (result.ok) {
      const green = `re-ran ${scope} in the raising worktree: green on attempt ${attempt} of ${attempts}`;
      // Named tests the concern called flaky are confirmed problem tests: they
      // are skipped and a repair task owns them. No named test closes as ok.
      return named.length > 0
        ? {
            outcome: "temporary workaround",
            summary: `${green}; skipping ${named.join(", ")} until its repair task merges`,
            skipTests: named,
          }
        : { outcome: "ok", summary: green };
    }
    detail = result.detail;
  }
  return {
    outcome: "architect design needed",
    summary: `re-ran ${scope} in the raising worktree ${attempts} time(s); still red: ${detail}`,
  };
}

/** One `scripts/run-tests.ts` run in `runnerDir`; the report goes to a private temp path. */
async function runFocusedTests(
  runtime: KernelRuntime,
  runnerDir: string,
  files: readonly string[],
  timeoutSec: number,
): Promise<{ ok: true } | { ok: false; detail: string } | { error: string }> {
  // A private report keeps the run from writing the gate's declared JUnit path,
  // so the next gate cannot read a report this re-run left behind.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-flaky-"));
  try {
    const result = await runProcess({
      cmd: ["bun", RUN_TESTS, ...files],
      cwd: runnerDir,
      envAllowlist: runtime.configs.run.envAllowlist,
      env: { FACTORY_JUNIT_PATH: path.join(tmp, "junit.xml") },
      timeoutSec,
    });
    if (result.aborted) return { error: "flaky concern re-run was aborted" };
    if (result.timedOut) {
      return { error: `flaky concern re-run timed out after ${timeoutSec}s` };
    }
    if (result.code === 0) return { ok: true };
    return { ok: false, detail: failureDetail(result) };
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
  worktree: string,
): Promise<FlakyRecovery | { error: string }> {
  const gate = fastTestsGate(runtime);
  if (!gate) {
    return declaredTestsGate(runtime)
      ? noFastTestsGate()
      : {
          error:
            'repo declares no tests gate to re-run the flaky CI/CD concern; add a gate with id "tests" or a JUnit report',
        };
  }
  const checks = await runGates(runtime, worktree, {
    only: new Set([gate.id]),
  });
  const infra = checks.find((check) => !check.ok && isInfraCheck(check));
  if (infra)
    return { error: `tests gate "${gate.id}" could not run: ${infra.summary}` };
  const red = checks.filter((check) => !check.ok);
  if (red.length === 0) {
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

function noFastTestsGate(): { error: string } {
  return {
    error:
      "repo declares no fast tests gate to re-run the flaky CI/CD concern; its tests gate is slow-tier",
  };
}

/** The gate id this repo uses for its suite, else its single JUnit owner. */
function testsGate(gates: readonly GateConfig[]): GateConfig | undefined {
  const named = gates.find((gate) => gate.id === "tests" || gate.id === "test");
  if (named) return named;
  const junit = gates.filter((gate) => gate.format?.junit !== undefined);
  return junit.length === 1 ? junit[0] : undefined;
}
