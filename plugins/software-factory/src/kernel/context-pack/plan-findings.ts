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

/** One undisposed concern line for the tech lead's brief: the id it names in `planCheck.concerns`, its kind, what the concern is, any tasks the PM marked held, and where it was raised. */
export function formatOpenConcern(
  concern: ForwardedConcern,
  held: readonly string[] = [],
): string {
  const repeats =
    concern.occurrences && concern.occurrences > 1
      ? ` x${concern.occurrences}`
      : "";
  const holds =
    held.length > 0 ? ` · holds ${[...held].sort().join(", ")}` : "";
  const earlier = concern.earlier ? ` · reopened after ${concern.earlier}` : "";
  return `- ${concern.id} [${concern.kind}]${repeats}: ${concern.text}${
    concern.evidence ? ` (${concern.evidence})` : ""
  }${holds}${earlier} — ${concern.source}`;
}
