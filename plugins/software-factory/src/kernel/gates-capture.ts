/** The capture evidence and record details a gate run keeps. */

import type { Finding, FindingOverflow } from "../core/checks/findings.js";
import type { ProcessResult } from "../core/proc.js";
import type { HostPlatform } from "../core/os/types.js";
import { gateRunWallSec } from "./gate-command.js";
import { gateEvidenceLines, gateStartCause } from "./gates-normalise.js";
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
import { GATE_WALL_MS_DETAIL } from "./test-runtimes-types.js";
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
): Record<string, unknown> {
  const details: Record<string, unknown> = {
    roots: [...roots],
    ...load,
  };
  const fault = res && hostFault(res);
  if (res && fault) {
    details.kind = "infra";
    details.cause =
      fault === "timeout"
        ? `timed out after ${Number(gateRunWallSec(gate, platform, runBudget).toPrecision(4))}s`
        : fault === "killed"
          ? killedSummary(res)
          : gateStartCause(res.stderr, res.code ?? 1);
  }
  applyGateCleanup(details, cleanup);
  if (res) details[GATE_WALL_MS_DETAIL] = Math.max(0, res.durationMs);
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
