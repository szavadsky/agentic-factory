/** Report file naming shared by the writers, the schedule and dashboard readers. */

import { REPORTS_DIR, type ReportFileRef, type ReportKind } from "./types.js";

const REPORT_NAME =
  /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d\.\d{3}Z)(-agent)?\.md$/;

/** Goal-relative path of the report written at `at` for `kind`. */
export function reportRel(at: number, kind: ReportKind = "mechanical"): string {
  const stamp = new Date(at).toISOString().replaceAll(":", "-");
  return `${REPORTS_DIR}/${stamp}${kind === "agent" ? "-agent" : ""}.md`;
}

/** Parses one report file name; undefined for any other file. */
export function parseReportFile(name: string): ReportFileRef | undefined {
  const match = REPORT_NAME.exec(name);
  if (match === null) return undefined;
  const at = Date.parse(`${match[1]}:${match[2]}:${match[3]}`);
  if (Number.isNaN(at)) return undefined;
  return {
    name,
    rel: `${REPORTS_DIR}/${name}`,
    at,
    kind: match[4] === undefined ? "mechanical" : "agent",
  };
}
