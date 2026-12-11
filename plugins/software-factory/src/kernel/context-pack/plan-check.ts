/** The plan-check pack section: the goal's own report and each drained epic's. */

import { SECTION_HEADINGS } from "./append.js";
import type { ContextPackInput, PlanCheckPack } from "./types.js";

/** One check's report lines, indented under its scope when nested. */
function planCheckReportLines(check: PlanCheckPack, indent = ""): string[] {
  const record = check.record ? ` — record: ${check.record}` : "";
  const lines = [
    `${indent}- iteration ${check.iteration}, verdict ${check.verdict}${record}`,
  ];
  if (check.reason) {
    lines.push(`${indent}- checker did not run: ${check.reason}`);
  }
  return lines;
}

export function appendPlanCheck(
  lines: string[],
  input: ContextPackInput,
): void {
  const check = input.planCheck;
  const epics = input.epicPlanChecks ?? [];
  if (!check && epics.length === 0) return;
  lines.push("", SECTION_HEADINGS.planCheck);
  if (check) lines.push(...planCheckReportLines(check));
  for (const entry of epics) {
    lines.push(`- epic \`${entry.epic}\` drained: ${entry.cause}`);
    lines.push(
      ...(entry.check
        ? planCheckReportLines(entry.check, "  ")
        : ["  - no plan-check report"]),
    );
  }
}
