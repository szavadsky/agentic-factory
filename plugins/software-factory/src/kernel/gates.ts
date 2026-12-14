import fs from "node:fs";
import { findingErrorCount } from "../core/checks/findings.js";
import type { Finding, FindingOverflow } from "../core/checks/findings.js";
import type { CheckAttribution, CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import type { ProcessResult } from "../core/proc.js";
import { errorMessage } from "../core/text.js";
import { AcquireAborted, type Semaphores } from "../core/semaphores.js";
import {
  ledgerCheckIdentities,
  ledgerPreexistingKey,
} from "./gate-identity-ledger-identities.js";
import {
  GATE_TIMEOUT_SEC,
  gateTimeoutSec,
  runGateCommand,
} from "./gate-command.js";
import { SKIP_EXCEPT_ENV, SKIP_TESTS_ENV, skipListPath } from "./cicd-skip.js";
import { gateCpusEnv } from "./gates-cpus.js";
import { applyCapture, captureSuffix, gateCapture } from "./gates-capture.js";
import {
  capGateOutput,
  gateFlakePath,
  gateReportPaths,
  isAdvisoryCheck,
  isIncompleteGateEvidence,
  isInfraCheck,
  normaliseGateReports,
  readGateFlakes,
  readGateReports,
} from "./gates-normalise.js";
import {
  gateFailureIdentities,
  gateSignatureKey,
  gateSignatures,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gates-signatures.js";
import type {
  DeclaredGateRun,
  FindingSource,
  GateCapture,
  GateLoad,
} from "./gates-types.js";
import { resolveGates } from "./infra.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import { GATE_WALL_MS_DETAIL } from "./test-runtimes-types.js";
import { semaphoresFor } from "./semaphores.js";
import type { GateConfig, KernelRuntime } from "./types.js";

export { reapGateProcesses } from "../core/seam-processes.js";
export {
  capGateOutput,
  GATE_OUTPUT_CAP,
  isAdvisoryCheck,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
} from "./gates-normalise.js";
export {
  gateFailureIdentities,
  gateSignatureKey,
  gateSignatures,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gates-signatures.js";
export type { GateInfra } from "./gates-types.js";
export { GATE_TIMEOUT_SEC, gateTimeoutSec };

/** Cases a red gate's summary names before it counts the rest. */
const SUMMARY_CASES = 5;
/** Characters of one case name in a summary. */
const SUMMARY_NAME_CHARS = 120;

/** A finding's stable display label: its file, then its rule or message. */
function findingLabel(finding: Finding): string {
  const name = finding.rule ?? finding.message;
  return finding.file ? `${finding.file} > ${name}` : name;
}

/** A red test report's summary names what failed; other gates keep exit code. */
function reportSummary(
  findings: readonly Finding[],
  overflow: FindingOverflow | undefined,
): string {
  const failing = findingErrorCount(findings, overflow);
  const shown = findings
    .filter((finding) => finding.severity === "error")
    .slice(0, SUMMARY_CASES)
    .map((finding) => findingLabel(finding).slice(0, SUMMARY_NAME_CHARS));
  const rest = failing - shown.length;
  return `${failing} failing: ${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}`;
}

/** A gate is green on a clean exit, and on a deciding report with no error. */
function gatePassed(
  res: ProcessResult,
  findings: readonly Finding[],
  reportDecides: boolean,
  overflow: FindingOverflow | undefined,
): boolean {
  if (res.timedOut || res.code !== 0) return false;
  if (!reportDecides) return true;
  return findingErrorCount(findings, overflow) === 0;
}

/** The one line a fix turn reads: why the gate is red, or `pass`. */
function gateSummary(
  gate: GateConfig,
  res: ProcessResult,
  findings: readonly Finding[],
  overflow: FindingOverflow | undefined,
  note: string | undefined,
  flakeError: string | undefined,
  ok: boolean,
  reportDecides: boolean,
  capture: GateCapture,
): string {
  const suffix = note ? `; note: ${note}` : "";
  if (ok) return `pass${suffix}`;
  if (res.timedOut) return `timed out after ${gateTimeoutSec(gate)}s`;
  if (res.code === 126 || res.code === 127) return `exit ${res.code}`;
  if (flakeError) return `${flakeError}${captureSuffix(capture)}`;
  if (reportDecides && findingErrorCount(findings, overflow) > 0)
    return `${reportSummary(findings, overflow)}${suffix}${captureSuffix(capture)}`;
  return `exit ${res.code}${suffix}${captureSuffix(capture)}`;
}

/**
 * What the record keeps of one gate run: roots, host load, its own wall,
 * findings, the capture's evidence and its failure kind.
 */
function gateDetails(
  gate: GateConfig,
  cwd: string,
  findings: readonly Finding[],
  capture: GateCapture,
  note: string | undefined,
  flakeError: string | undefined,
  load: GateLoad,
  res?: ProcessResult,
  testRuntimes?: Record<string, number>,
  testRunConditions?: TestRunConditions,
): Record<string, unknown> {
  const details: Record<string, unknown> = {
    roots: [cwd],
    ...load,
  };
  if (res?.timedOut) {
    details.kind = "infra";
    details.cause = `timed out after ${gateTimeoutSec(gate)}s`;
  } else if (res && (res.code === 126 || res.code === 127)) {
    details.kind = "infra";
    details.cause = `exit ${res.code}`;
  }
  if (res) details[GATE_WALL_MS_DETAIL] = Math.max(0, res.durationMs);
  if (findings.length > 0) details.findings = findings;
  applyCapture(details, capture);
  if (testRuntimes) details.testRuntimes = testRuntimes;
  if (testRunConditions) details.testRunConditions = testRunConditions;
  if (note) details.note = note;
  const legacyError = flakeError ?? note;
  if (legacyError) details.error = legacyError;
  return details;
}

/**
 * Runs one gate holding the semaphores it declares, so a live turn naming the
 * same semaphore finishes first. Names are global: a gate and a turn share one
 * count, whichever layer declared the limit.
 */
export async function runDeclaredGate(
  cwd: string,
  gate: GateConfig,
  semaphores?: Semaphores,
  signal?: AbortSignal,
  skipEnv?: Record<string, string>,
): Promise<DeclaredGateRun> {
  const names = gate.semaphores ?? [];
  const release = await semaphores?.acquire(names, signal);
  try {
    // A grant can land in the abort's tick; spawning now would outlive the reap.
    if (signal?.aborted) throw new AcquireAborted();
    const env = { ...gateCpusEnv(names, semaphores), ...(skipEnv ?? {}) };
    return await runGateUnheld(cwd, gate, env, signal);
  } finally {
    release?.();
  }
}

/** The flake record a runner left, or the fault that made it unreadable. */
function readFlakes(flakePath: string | undefined): {
  flaky: string[];
  error?: string;
} {
  if (!flakePath) return { flaky: [] };
  try {
    return { flaky: readGateFlakes(flakePath) };
  } catch (error) {
    return {
      flaky: [],
      error: errorMessage(error),
    };
  }
}

/**
 * Runs one gate as declared and records what it produced. A declared report is
 * written to its worktree-relative path — `junit` is also exported as
 * `FACTORY_JUNIT_PATH` for runners that honour it — and read once into the one
 * findings model; a declared report anomaly is a note beside the exit code,
 * never the decider; an unreadable flake record still fails loudly. `extraEnv`
 * carries the gate's exported CPU share.
 */
async function runGateUnheld(
  cwd: string,
  gate: GateConfig,
  extraEnv?: Record<string, string>,
  signal?: AbortSignal,
): Promise<DeclaredGateRun> {
  const paths = gateReportPaths(gate, cwd);
  for (const file of Object.values(paths)) {
    if (file) fs.rmSync(file, { force: true });
  }
  const flakePath = gateFlakePath(gate, cwd);
  if (flakePath) fs.rmSync(flakePath, { force: true });
  const commandEnv: Record<string, string> = {
    ...(extraEnv ?? {}),
    ...(paths.junit ? { FACTORY_JUNIT_PATH: paths.junit } : {}),
    ...(flakePath ? { FACTORY_FLAKE_PATH: flakePath } : {}),
    ...(paths.conditions
      ? { FACTORY_RUN_CONDITIONS_PATH: paths.conditions }
      : {}),
  };
  const { result: res, load } = await runGateCommand(
    cwd,
    gate,
    gate.command,
    commandEnv,
    signal,
  );
  const reports = readGateReports(cwd, gate);
  const capped = capGateOutput(`${res.stdout}\n${res.stderr}`, [cwd]);
  const droppedBytes = res.outputDroppedBytes ?? 0;
  let findings: Finding[] = [];
  let findingSource: FindingSource = "log";
  let findingOverflow: FindingOverflow | undefined;
  let testRuntimes: Record<string, number> | undefined;
  let testRunConditions: TestRunConditions | undefined;
  let note = reports.note;
  const { flaky, error: flakeError } = readFlakes(flakePath);
  try {
    const normalised = await normaliseGateReports(
      gate,
      {
        ...reports.contents,
        exitCode: res.code,
        log: capped.evidence,
      },
      cwd,
    );
    findings = normalised.findings;
    findingSource = normalised.findingSource;
    findingOverflow = normalised.findingOverflow;
    testRuntimes = normalised.testRuntimes;
    testRunConditions = normalised.testRunConditions;
  } catch (error) {
    note ??= errorMessage(error);
  }
  const ok =
    gatePassed(res, findings, reports.reportDecides, findingOverflow) &&
    flakeError === undefined;
  const capture = gateCapture(
    capped,
    droppedBytes,
    ok,
    findingSource,
    findings,
    findingOverflow,
  );
  return {
    res,
    check: {
      name: gate.id,
      ok,
      summary: gateSummary(
        gate,
        res,
        findings,
        findingOverflow,
        note,
        flakeError,
        ok,
        reports.reportDecides,
        capture,
      ),
      output: capped.output,
      fingerprint: fingerprintText(
        `${gate.id}:${
          findings.length > 0
            ? findings
                .map((finding) => finding.fingerprint)
                .sort()
                .join(",")
            : capped.output
        }`,
        { lowercase: false },
      ),
      ...(gate.advisory && !ok ? { advisory: true } : {}),
      ...(flaky.length > 0 ? { flaky } : {}),
      details: gateDetails(
        gate,
        cwd,
        findings,
        capture,
        note,
        flakeError,
        load,
        res,
        testRuntimes,
        testRunConditions,
      ),
    },
  };
}

/**
 * Runs the repo-config and discovered gates in `cwd`. Gates are commands, not
 * the v2 check pipeline: kernel-0 only needs a red/green signal and the output
 * a fix turn must read. `only` re-runs a subset after a red run. Runs in
 * different worktrees of one repo wait only on the semaphores a gate declares;
 * gates naming none run in parallel.
 */
export async function runGates(
  runtime: KernelRuntime,
  cwd: string,
  opts: {
    only?: ReadonlySet<string>;
    signal?: AbortSignal;
    /** The task the gates run for: its own CI/CD skip entries stay off. */
    owner?: string;
  } = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const only = opts.only;
  const declared = resolveGates(
    runtime.store.goalDir,
    runtime.configs.repo.gates,
    runtime.infraHandling?.advisoryGates,
  );
  const gates =
    only === undefined
      ? declared
      : declared.filter((gate) => only.has(gate.id));
  for (const gate of gates) {
    if (opts.signal?.aborted) break;
    try {
      const { check } = await runDeclaredGate(
        cwd,
        gate,
        semaphoresFor(runtime.configs),
        opts.signal,
        {
          [SKIP_TESTS_ENV]: skipListPath(runtime.store.goalDir),
          ...(opts.owner ? { [SKIP_EXCEPT_ENV]: opts.owner } : {}),
        },
      );
      results.push(check);
    } catch (error) {
      if (error instanceof AcquireAborted) break;
      throw error;
    }
  }
  return results;
}

function failingChecks(checks: readonly CheckResult[]): CheckResult[] {
  return checks.filter((c) => !c.ok);
}

/** The reds that block: every failure except an advisory one. */
function blockingFailures(checks: readonly CheckResult[]): CheckResult[] {
  return failingChecks(checks).filter((c) => !isAdvisoryCheck(c));
}

/**
 * Marks every red of a task's run advisory. The task still records and shows
 * the output; no gate, fix round or merge charges it.
 */
export function advisoryChecks(checks: readonly CheckResult[]): CheckResult[] {
  return checks.map((check) =>
    check.ok || isAdvisoryCheck(check) ? check : { ...check, advisory: true },
  );
}

/**
 * Stamps each failing check with its owner, from the `preexisting` set the run
 * was judged by, so derive reads the attribution instead of looking the
 * baseline up again. Green checks and infra reds carry none: an infra gate
 * that could not start is not a red verdict on the tree.
 */
export function stampAttribution(
  checks: readonly CheckResult[],
  preexisting: ReadonlySet<string>,
): CheckResult[] {
  const own = new Set(newGateFailures(checks, preexisting));
  return checks.map((check) => {
    if (check.ok || isInfraCheck(check) || isAdvisoryCheck(check)) return check;
    const attribution: CheckAttribution = own.has(check) ? "new" : "inherited";
    return { ...check, attribution };
  });
}

/**
 * The failing checks a record charges the task: every red it holds except the
 * ones stamped `inherited` when it closed. A record written before the stamp
 * carries none, so its reds keep the reading they had then.
 */
export function attributedFailures(
  checks: readonly CheckResult[] | undefined,
): CheckResult[] {
  return blockingFailures(checks ?? []).filter(
    (check) => check.attribution !== "inherited",
  );
}

/** Whether a record's checks carry the close-time attribution stamp. */
export function checksAttributed(
  checks: readonly CheckResult[] | undefined,
): boolean {
  return (checks ?? []).some((check) => check.attribution !== undefined);
}

/** Compact red-gate text for an implementer's next turn; empty when green. */
export function formatFailingChecks(
  checks: readonly CheckResult[] | undefined,
): string {
  if (!checks || checks.length === 0) return "";
  return failingChecks(checks)
    .map(
      (c) =>
        `### ${c.name}${isAdvisoryCheck(c) ? " (advisory)" : ""}: ${c.summary}\n${c.output}`,
    )
    .join("\n\n");
}

/**
 * Failing gates that are the task's own: an inherited failure is dropped only
 * when every identity it fails for is already in the base's pre-existing set
 * (KERNEL0 §6); one new identity under the same gate name still forces a fix
 * round and blocks the merge. The identity is the finding model's fingerprint
 * when the run named report failures, else the output-line signature.
 */
export function newGateFailures(
  checks: readonly CheckResult[],
  preexisting: ReadonlySet<string>,
): CheckResult[] {
  return blockingFailures(checks).filter((check) => {
    // An incomplete identity cannot be matched: fresh adjudication, never a
    // matching tail read as inherited.
    if (isIncompleteGateEvidence(check)) return true;
    const identities = gateFailureIdentities(check);
    // A silent red gate offers only its name, exactly as before signature
    // matching: there is no evidence that this run's failure is a new one.
    const rawUnmatched =
      identities.size === 0
        ? !preexisting.has(
            gateSignatureKey(check.name, UNIDENTIFIED_GATE_FAILURE),
          )
        : [...identities].some((identity) => !preexisting.has(identity));
    if (!rawUnmatched) return false;
    return ledgerCheckIdentities(check).some(
      (id) => !preexisting.has(ledgerPreexistingKey(id.gate, id.fingerprint)),
    );
  });
}

/**
 * The red a gate run charges its tree: the failures that are new against the
 * base's pre-existing set, minus infra stops — a gate that could not start is
 * no verdict on the tree.
 */
export function newRedChecks(
  checks: readonly CheckResult[],
  preexisting: ReadonlySet<string>,
): CheckResult[] {
  return newGateFailures(checks, preexisting).filter(
    (check) => !isInfraCheck(check),
  );
}

/**
 * Failing test names of one red gate for its `gate-flake` record: the sorted
 * failure identities of the red run. A silent red gate offers only its name,
 * recorded as the unidentified failure its checks record matches on.
 */
export function gateFlakeTests(check: CheckResult): string[] {
  const signatures = gateSignatures(check);
  if (signatures.size === 0) return [UNIDENTIFIED_GATE_FAILURE];
  return [...signatures].sort();
}
