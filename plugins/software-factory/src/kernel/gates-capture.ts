/** The capture evidence a gate record keeps and the display note that explains it. */

import type { Finding, FindingOverflow } from "../core/checks/findings.js";
import type {
  CappedGateOutput,
  FindingSource,
  GateCapture,
} from "./gates-types.js";
import { gateEvidenceLines } from "./gates-normalise.js";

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

/** Marks a red whose displayed output is not the whole run; silence stays bare. */
export function captureSuffix(capture: GateCapture): string {
  if (capture.droppedBytes > 0)
    return `; output truncated at capture (${capture.droppedBytes} bytes dropped)`;
  return capture.displayTruncated ? "; output truncated for display" : "";
}
