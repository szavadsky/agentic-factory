import type { QaReport } from "./qa-types.js";
import type { Outcome } from "./types.js";

/**
 * The QA report a record carries, or undefined when it carries none or a
 * malformed one. Records are read from disk, so this guard never trusts the
 * shape the writer should have produced.
 */
export function qaReportOf(outcome: Outcome | undefined): QaReport | undefined {
  if (!outcome) return undefined;
  const qa = (outcome as Outcome & { qa?: unknown }).qa;
  if (typeof qa !== "object" || qa === null) return undefined;
  const report = qa as { verdict?: unknown; findings?: unknown };
  if (report.verdict !== "accept" && report.verdict !== "changes")
    return undefined;
  const findings = Array.isArray(report.findings)
    ? report.findings.filter(
        (finding): finding is string =>
          typeof finding === "string" && finding.trim() !== "",
      )
    : [];
  return { verdict: report.verdict, findings };
}
