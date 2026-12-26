/** Cleanup log lines for acpx session retention. */

import { logger } from "../../core/logger.js";
import type { AcpxSessionRetentionResult } from "./retention-types.js";

const MAX_REPORTED_FAILURES = 5;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export function logAcpxStoreSummary(
  result: AcpxSessionRetentionResult,
  retentionHours: number,
  sessionsDir: string,
): void {
  if (
    result.removedRecords === 0 &&
    result.removedCompanionFiles === 0 &&
    result.removedTempEntries === 0
  ) {
    return;
  }
  const tempLabel =
    result.removedTempEntries === 1 ? "temp entry" : "temp entries";
  logger.info(
    `[factory] acpx session cleanup: removed ${result.removedRecords} record(s), ${result.removedCompanionFiles} companion file(s), ${result.removedTempEntries} ${tempLabel} older than ${retentionHours}h (${formatBytes(result.bytesFreed)} freed) in ${sessionsDir}`,
  );
}

export function warnAcpxCleanupFailures(
  result: AcpxSessionRetentionResult,
  sessionsDir: string,
): void {
  if (result.failures.length === 0) return;
  const shown = result.failures.slice(0, MAX_REPORTED_FAILURES).join("; ");
  const remaining = result.failures.length - MAX_REPORTED_FAILURES;
  const more = remaining > 0 ? `; +${remaining} more` : "";
  logger.warn(
    `[factory] acpx session cleanup: ${result.failures.length} failure(s) in ${sessionsDir}: ${shown}${more}`,
  );
}
