/** The capture evidence and record details a gate run keeps. */

import {
  findingErrorCount,
  type Finding,
  type FindingOverflow,
} from "../core/checks/findings.js";
import { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "../core/lease-store.js";
import { RUN_TIMEOUT_EXIT_CODE } from "../core/run-budget.js";
import { errorMessage } from "../core/text.js";
import type { ProcessResult } from "../core/proc.js";
import type { HostPlatform } from "../core/os/types.js";
import { gateRunWallSec } from "./gate-command.js";
import {
  gateEvidenceLines,
  gateStartCause,
  readGateFlakes,
  readGateTimingConcerns,
} from "./gates-normalise.js";
import { hostFault, killedSummary } from "./infra-gates.js";
import type {
  CappedGateOutput,
  FindingSource,
  GateCapture,
  GateCleanupFailure,
  GateLoad,
} from "./gates-types.js";
import type { RunBudget } from "../core/run-budget-types.js";
import type { FlowSlowdownConcern } from "../core/test-durations-types.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import {
  GATE_HOST_SLOWDOWN_DETAIL,
  GATE_QUEUE_WAIT_MS_DETAIL,
  GATE_WALL_MS_DETAIL,
} from "./gate-timing.js";
import type { GateConfig } from "./types.js";

/**
 * The capture evidence one gate record keeps. A report file names failures
 * independently of the console stream; a regex or log finding comes from that
 * stream, so a cut capture leaves its identity incomplete. A display cut alone
 * keeps the complete diagnostic lines and is not a loss.
 */
export function gateCapture(
  capped: CappedGateOutput,
  droppedBytes: number,
  ok: boolean,
  findingSource: FindingSource,
  findings: readonly Finding[],
  findingOverflow?: FindingOverflow,
): GateCapture {
  // A report file survives a cut console stream; a regex or log identity does
  // not, and a report with no error finding still falls back to the lines.
  const linesCarryIdentity = !findings.some(
    (finding) => finding.tool !== "log" && finding.severity === "error",
  );
  const identityFromReport = findingSource === "report" && !linesCarryIdentity;
  const overflowIncomplete =
    !linesCarryIdentity && (findingOverflow?.droppedErrors ?? 0) > 0;
  const streamIncomplete = !identityFromReport && droppedBytes > 0;
  return {
    displayTruncated: capped.truncated,
    droppedBytes,
    findingSource,
    ...(overflowIncomplete || streamIncomplete
      ? { identityIncomplete: true as const }
      : {}),
    ...(capped.truncated && droppedBytes === 0 && !ok
      ? { lines: gateEvidenceLines(capped.evidence) }
      : {}),
    ...(findingOverflow ? { findingOverflow } : {}),
  };
}

/** Adds a capture's evidence to a gate record, omitting what did not happen. */
export function applyCapture(
  details: Record<string, unknown>,
  capture: GateCapture,
): void {
  if (capture.findingSource) details.findingSource = capture.findingSource;
  if (capture.identityIncomplete) details.identityIncomplete = true;
  if (capture.displayTruncated) details.outputTruncated = true;
  if (capture.droppedBytes > 0)
    details.captureDroppedBytes = capture.droppedBytes;
  if (capture.lines && capture.lines.length > 0)
    details.evidenceLines = capture.lines;
  if (capture.findingOverflow)
    details.findingOverflow = capture.findingOverflow;
}

/**
 * Applies unresolved seam cleanup as a distinct infra cause beside whatever
 * command verdict (and start/timeout cause) the gate record already carries.
 */
export function applyGateCleanup(
  details: Record<string, unknown>,
  cleanup: GateCleanupFailure | undefined,
): void {
  if (!cleanup) return;
  details.kind = "infra";
  details.cause ??= cleanup.cause;
  details.cleanup = cleanup;
}

/** Marks a red whose displayed output is not the whole run; silence stays bare. */
export function captureSuffix(capture: GateCapture): string {
  if (capture.droppedBytes > 0)
    return `; output truncated at capture (${capture.droppedBytes} bytes dropped)`;
  return capture.displayTruncated ? "; output truncated for display" : "";
}

function gateFaultCause(
  gate: GateConfig,
  platform: HostPlatform,
  fault: NonNullable<ReturnType<typeof hostFault>>,
  res: ProcessResult,
  runBudget?: RunBudget,
): string {
  if (fault === "timeout") {
    return `timed out after ${Number(gateRunWallSec(gate, platform, runBudget).toPrecision(4))}s`;
  }
  if (fault === "killed") return killedSummary(res);
  if (fault === "lease-wait") return "lease wait timed out";
  return gateStartCause(res.stderr, res.code ?? 1);
}

/** A gate is green on a clean exit, and on a deciding report with no error. */
export function gatePassed(
  res: ProcessResult,
  findings: readonly Finding[],
  reportDecides: boolean,
  overflow: FindingOverflow | undefined,
): boolean {
  if (res.timedOut || res.code !== 0) return false;
  if (!reportDecides) return true;
  return findingErrorCount(findings, overflow) === 0;
}

/** The flake record a runner left, or the fault that made it unreadable. */
export function readFlakes(flakePath: string | undefined): {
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

/** Advisory timing concerns a runner left, or the fault that made them unreadable. */
export function readTimingConcerns(timingConcernsPath: string | undefined): {
  concerns: FlowSlowdownConcern[];
  note?: string;
} {
  if (!timingConcernsPath) return { concerns: [] };
  try {
    return { concerns: readGateTimingConcerns(timingConcernsPath) };
  } catch (error) {
    return {
      concerns: [],
      note: errorMessage(error),
    };
  }
}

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

/** The one line a fix turn reads: why the gate is red, or `pass`. */
export function gateSummary(
  gate: GateConfig,
  platform: HostPlatform,
  res: ProcessResult,
  findings: readonly Finding[],
  overflow: FindingOverflow | undefined,
  note: string | undefined,
  flakeError: string | undefined,
  ok: boolean,
  reportDecides: boolean,
  capture: GateCapture,
  runBudget?: RunBudget,
  timingConcernCount = 0,
): string {
  const suffix = note ? `; note: ${note}` : "";
  const timingSuffix =
    timingConcernCount > 0
      ? `; ${timingConcernCount} timing ${timingConcernCount === 1 ? "concern" : "concerns"}`
      : "";
  if (ok) return `pass${timingSuffix}${suffix}`;
  if (res.timedOut || res.code === RUN_TIMEOUT_EXIT_CODE)
    return `timed out after ${Number(
      gateRunWallSec(gate, platform, runBudget).toPrecision(4),
    )}s`;
  if (res.code === 126 || res.code === 127) return `exit ${res.code}`;
  if (res.code === LEASE_WAIT_TIMEOUT_EXIT_CODE) return "lease wait timed out";
  const fault = hostFault(res);
  if (fault === "killed") return killedSummary(res);
  if (fault === "start")
    return `could not start: ${gateStartCause(res.stderr, res.code ?? 1)}`;
  if (flakeError) return `${flakeError}${captureSuffix(capture)}`;
  if (reportDecides && findingErrorCount(findings, overflow) > 0)
    return `${reportSummary(findings, overflow)}${suffix}${captureSuffix(capture)}`;
  return `exit ${res.code}${suffix}${captureSuffix(capture)}`;
}

/**
 * What the record keeps of one gate run: roots, host load, its own wall,
 * findings, the capture's evidence and its failure kind.
 */
export function gateDetails(
  gate: GateConfig,
  platform: HostPlatform,
  roots: readonly string[],
  findings: readonly Finding[],
  capture: GateCapture,
  note: string | undefined,
  flakeError: string | undefined,
  load: GateLoad,
  res?: ProcessResult,
  testRuntimes?: Record<string, number>,
  testRunConditions?: TestRunConditions,
  cleanup?: GateCleanupFailure,
  runBudget?: RunBudget,
  timingConcerns?: readonly FlowSlowdownConcern[],
  hostSlowdown?: number,
): Record<string, unknown> {
  const details: Record<string, unknown> = {
    roots: [...roots],
    ...load,
  };
  const fault = res && hostFault(res);
  if (res && fault) {
    details.kind = "infra";
    details.cause = gateFaultCause(gate, platform, fault, res, runBudget);
  }
  applyGateCleanup(details, cleanup);
  if (res) {
    const waitedMs = res.waitedMs ?? 0;
    details[GATE_WALL_MS_DETAIL] = Math.max(0, res.durationMs - waitedMs);
    if (waitedMs > 0) details[GATE_QUEUE_WAIT_MS_DETAIL] = waitedMs;
  }
  if (hostSlowdown !== undefined)
    details[GATE_HOST_SLOWDOWN_DETAIL] = hostSlowdown;
  if (findings.length > 0) details.findings = findings;
  applyCapture(details, capture);
  if (testRuntimes) details.testRuntimes = testRuntimes;
  if (testRunConditions) details.testRunConditions = testRunConditions;
  if (timingConcerns && timingConcerns.length > 0) {
    details.timingConcerns = timingConcerns;
  }
  if (note) details.note = note;
  const legacyError = flakeError ?? note;
  if (legacyError) details.error = legacyError;
  return details;
}
