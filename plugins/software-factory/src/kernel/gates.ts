import fs from "node:fs";
import type { Finding, FindingOverflow } from "../core/checks/findings.js";
import type { CheckAttribution, CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import {
  LEASE_PRIORITY_ENV,
  resolveLeasePriority,
} from "../core/lease-priority.js";
import type { Lease } from "../core/lease-store-types.js";
import { hostOs } from "../core/os/index.js";
import type { HostPlatform } from "../core/os/types.js";
import { AcquireAborted } from "../core/semaphores.js";
import { TIMING_CONCERNS_PATH_ENV } from "../core/test-durations.js";
import { errorMessage } from "../core/text.js";
import { SKIP_EXCEPT_ENV, SKIP_TESTS_ENV, skipListPath } from "./cicd-skip.js";
import { runGateHolding } from "./gate-alone.js";
import {
  GATE_TIMEOUT_SEC,
  gateOsForPlatform,
  gateRunWallSec,
  gateTimeoutSec,
  removeGateEnvDirs,
  runGateCommand,
} from "./gate-command.js";
import { gateLeaseRequest, gateLimitSnapshot } from "./gate-lease-request.js";
import {
  isKnownRed,
  ledgerPreexistingKey,
} from "./gate-identity-ledger-identities.js";
import {
  gateCapture,
  gateDetails,
  gatePassed,
  gateSummary,
  readFlakes,
  readTimingConcerns,
} from "./gates-capture.js";
import { GateLeaseWaitError } from "./gate-lease-wait-error.js";
import { gateCpusEnv } from "./gates-cpus.js";
import {
  blockingFailures,
  capGateOutput,
  failingChecks,
  gateFlakePath,
  gateReportPaths,
  gateTimingConcernsPath,
  gateWaitInfraCheck,
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  normaliseGateReports,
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
  GateLeaseOptions,
  GateOs,
  SemaphoreLimits,
} from "./gates-types.js";
import { resolveGates } from "./infra.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import {
  configuredSemaphoreLease,
  scopeFromDeclaredIn,
} from "./semaphore-leases.js";
import type { GateConfig, KernelRuntime } from "./types.js";

export { reapGateProcesses } from "../core/seam-processes.js";
export {
  capGateOutput,
  GATE_OUTPUT_CAP,
  isAdvisoryCheck,
  isCleanupUnresolved,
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
export { GATE_TIMEOUT_SEC, gateOsForPlatform, gateRunWallSec, gateTimeoutSec };

/**
 * Runs one gate holding the semaphores it declares, so a live turn naming the
 * same semaphore finishes first. Names are global: a gate and a turn share one
 * count, whichever layer declared the limit. A run the host failed is repeated
 * alone (`gate-alone`); GateLeaseWaitError means no run happened at all.
 */
export async function runDeclaredGate(
  cwd: string,
  gate: GateConfig,
  semaphores?: SemaphoreLimits,
  signal?: AbortSignal,
  skipEnv?: Record<string, string>,
  os?: GateOs,
  waitMs?: number,
  leaseOptions?: GateLeaseOptions,
  leasePriority?: number,
): Promise<DeclaredGateRun> {
  const leaseOpts =
    typeof leaseOptions === "string"
      ? {
          declaredIn: leaseOptions,
          scope: scopeFromDeclaredIn(leaseOptions, cwd),
        }
      : leaseOptions;
  const priority = resolveLeasePriority(leasePriority);
  return runGateHolding(
    gate,
    semaphores,
    signal,
    waitMs,
    (lease, gateSignal) => {
      const env = {
        ...gateCpusEnv(gate.semaphores ?? [], semaphores, gate.minimum),
        [LEASE_PRIORITY_ENV]: String(priority),
        ...(skipEnv ?? {}),
      };
      return runGateUnheld(cwd, gate, env, gateSignal, os, lease);
    },
    leaseOpts,
    priority,
  );
}

/** Clears stale sidecars and prepares the gate command's report/sidecar env. */
function prepareGateSidecars(
  gate: GateConfig,
  cwd: string,
  extraEnv?: Record<string, string | undefined>,
) {
  const paths = gateReportPaths(gate, cwd);
  for (const file of Object.values(paths)) {
    if (file) fs.rmSync(file, { force: true });
  }
  const flakePath = gateFlakePath(gate, cwd);
  if (flakePath) fs.rmSync(flakePath, { force: true });
  const timingConcernsPath = gateTimingConcernsPath(gate, cwd);
  if (timingConcernsPath) fs.rmSync(timingConcernsPath, { force: true });
  const commandEnv: Record<string, string | undefined> = {
    ...(extraEnv ?? {}),
    ...(paths.junit ? { FACTORY_JUNIT_PATH: paths.junit } : {}),
    ...(paths.sarif ? { FACTORY_SARIF_PATH: paths.sarif } : {}),
    ...(flakePath ? { FACTORY_FLAKE_PATH: flakePath } : {}),
    ...(timingConcernsPath
      ? { [TIMING_CONCERNS_PATH_ENV]: timingConcernsPath }
      : {}),
    ...(paths.conditions
      ? { FACTORY_RUN_CONDITIONS_PATH: paths.conditions }
      : {}),
  };
  return { flakePath, timingConcernsPath, commandEnv };
}

/**
 * Runs one gate as declared and records what it produced. A declared report is
 * written to its worktree-relative path — `junit` and `sarif` are also
 * exported as `FACTORY_JUNIT_PATH` and `FACTORY_SARIF_PATH` for runners that
 * honour them — and read once into the one findings model; a declared report
 * anomaly is a note beside the exit code, never the settler; an unreadable
 * flake record still fails loudly. `extraEnv` carries the gate's exported CPU
 * share.
 */
async function runGateUnheld(
  cwd: string,
  gate: GateConfig,
  extraEnv?: Record<string, string | undefined>,
  signal?: AbortSignal,
  os?: GateOs,
  lease?: Lease,
): Promise<DeclaredGateRun> {
  const platform = os?.platform ?? hostOs().platform;
  const { flakePath, timingConcernsPath, commandEnv } = prepareGateSidecars(
    gate,
    cwd,
    extraEnv,
  );
  try {
    const {
      result: res,
      load,
      roots,
      cleanup,
      runBudget,
    } = await runGateCommand(
      cwd,
      gate,
      gate.command,
      commandEnv,
      signal,
      os,
      lease,
    );
    const reports = readGateReports(cwd, gate);
    const capped = capGateOutput(`${res.stdout}\n${res.stderr}`, roots);
    const droppedBytes = res.outputDroppedBytes ?? 0;
    let findings: Finding[] = [];
    let findingSource: FindingSource = "log";
    let findingOverflow: FindingOverflow | undefined;
    let testRuntimes: Record<string, number> | undefined;
    let testRunConditions: TestRunConditions | undefined;
    let note = reports.note;
    const { flaky, error: flakeError } = readFlakes(flakePath);
    const { concerns: timingConcerns, note: timingNote } =
      readTimingConcerns(timingConcernsPath);
    if (timingNote) note ??= timingNote;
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
      ...(runBudget ? { runBudget } : {}),
      check: {
        name: gate.id,
        ok,
        summary: gateSummary(
          gate,
          platform,
          res,
          findings,
          findingOverflow,
          note,
          flakeError,
          ok,
          reports.reportDecides,
          capture,
          runBudget,
          timingConcerns.length,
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
          platform,
          roots,
          findings,
          capture,
          note,
          flakeError,
          load,
          res,
          testRuntimes,
          testRunConditions,
          cleanup,
          runBudget,
          timingConcerns,
        ),
      },
    };
  } finally {
    await removeGateEnvDirs(cwd, gate);
  }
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
    /** Absent reads the launch's, whose abort then throws AcquireAborted. */
    signal?: AbortSignal;
    /** The task the gates run for: its own CI/CD skip entries stay off. */
    owner?: string;
    /** The platform the gates run under; absent reads the host's. */
    platform?: HostPlatform;
    /** Priority for acquiring gate leases; absent uses the default. */
    leasePriority?: number;
  } = {},
): Promise<CheckResult[]> {
  // One snapshot for command, CPU share and lease: a reload mid-run swaps the bundle.
  const configs = runtime.configs;
  const signal = opts.signal ?? runtime.signals?.signal;
  const results: CheckResult[] = [];
  const only = opts.only;
  const declared = resolveGates(
    runtime.store.goalDir,
    configs.repo.gates,
    runtime.infraHandling?.advisoryGates,
  );
  const gates =
    only === undefined
      ? declared
      : declared.filter((gate) => only.has(gate.id));
  const semaphores = gateLimitSnapshot(configs, gates);
  const gateLease: GateLeaseOptions = {
    declaredIn: configs.files?.repo,
    resolve: (name) =>
      configuredSemaphoreLease(name, configs, runtime.paths.repoRoot),
  };
  const priority = resolveLeasePriority(opts.leasePriority);
  for (const gate of gates) {
    if (signal?.aborted) break;
    const leaseOptions =
      gateLeaseRequest(configs, runtime.paths.repoRoot, gate.id) ?? gateLease;
    try {
      const { check } = await runDeclaredGate(
        cwd,
        gate,
        semaphores,
        signal,
        {
          [SKIP_TESTS_ENV]: skipListPath(runtime.store.goalDir),
          ...(opts.owner ? { [SKIP_EXCEPT_ENV]: opts.owner } : {}),
        },
        gateOsForPlatform(opts.platform),
        undefined,
        leaseOptions,
        priority,
      );
      results.push(check);
    } catch (error) {
      if (error instanceof GateLeaseWaitError) {
        results.push(gateWaitInfraCheck(gate, error));
        continue;
      }
      if (error instanceof AcquireAborted) break;
      throw error;
    }
  }
  // A partial list must never be judged: the launch's abort ends the caller too.
  if (opts.signal === undefined && signal?.aborted) throw new AcquireAborted();
  return results;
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
    // Unresolved cleanup or an incomplete identity cannot be matched:
    // fresh adjudication, never a matching tail read as inherited.
    if (isCleanupUnresolved(check) || isIncompleteGateEvidence(check)) {
      return true;
    }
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
    return !isKnownRed(check, (id) =>
      preexisting.has(ledgerPreexistingKey(id.gate, id.fingerprint)),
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
  if (isIncompleteGateEvidence(check)) return [UNIDENTIFIED_GATE_FAILURE];
  const signatures = gateSignatures(check);
  if (signatures.size === 0) return [UNIDENTIFIED_GATE_FAILURE];
  return [...signatures].sort();
}
