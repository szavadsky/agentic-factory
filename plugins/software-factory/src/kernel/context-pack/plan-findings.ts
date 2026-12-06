/** Numbering and formatting plan-review findings. */

import type {
  ForwardedConcern,
  NumberedPlanFinding,
  PlanReviewPack,
} from "./types.js";

/** The findings in mark order: technical concerns first, then plan notes. */
export function numberedPlanFindings(
  findings: Pick<PlanReviewPack, "technical" | "planNotes">,
): NumberedPlanFinding[] {
  return [
    ...findings.technical.map((finding) => ({
      ...finding,
      kind: "technical" as const,
    })),
    ...findings.planNotes.map((finding) => ({
      ...finding,
      kind: "planNote" as const,
    })),
  ].map((finding, index) => ({ ...finding, number: index + 1 }));
}

/** One finding line: `<n>. [<source step>] <plan line> — <what would satisfy it>`. */
export function formatPlanFinding(finding: NumberedPlanFinding): string {
  const source = finding.source ? `[${finding.source}] ` : "";
  return `${finding.number}. ${source}${finding.planLine} — ${finding.finding}`;
}

/** One concern line for the checker's brief: the id it names in `planCheck.concerns`, what the concern is, any tasks the PM marked held, the PM's mark when one stands (`folded into <task>`, `closed as stale: <reason>`), and where it was raised. */
export function formatOpenConcern(
  concern: ForwardedConcern,
  held: readonly string[] = [],
  mark: string | undefined = undefined,
): string {
  const repeats =
    concern.occurrences && concern.occurrences > 1
      ? ` x${concern.occurrences}`
      : "";
  const holds =
    held.length > 0 ? ` · holds ${[...held].sort().join(", ")}` : "";
  const marked = mark ? ` · ${mark}` : "";
  return `- ${concern.id} [${concern.kind}/${concern.calibration}]${repeats}: ${concern.text}${
    concern.evidence ? ` (${concern.evidence})` : ""
  }${holds}${marked} — ${concern.source}`;
}
