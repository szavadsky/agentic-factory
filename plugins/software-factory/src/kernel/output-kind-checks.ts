/** Pure delivery checks and outcome guards shared by the output kinds. */

import type { z } from "zod";
import { jsonPathText } from "./findings.js";
import { outcomeSchemaTakes } from "./outcome-schemas.js";
import type { OutputKind, TurnFacts } from "./output-kind-types.js";
import type { QaReport } from "./qa-types.js";
import type { Outcome, ReviewVerdict } from "./types.js";

type CheckKind = Pick<
  OutputKind,
  "gate" | "requiresFindingsForChanges" | "summarizesChanges" | "schema"
>;

/** The QA report a record carries, or undefined when none or malformed. */
export function qaReportOf(outcome: Outcome | undefined): QaReport | undefined {
  if (!outcome) return undefined;
  const qa = (outcome as Outcome & { qa?: unknown }).qa;
  if (typeof qa !== "object" || qa === null) return undefined;
  const report = qa as { verdict?: unknown; findings?: unknown };
  if (report.verdict !== "accept" && report.verdict !== "changes") {
    return undefined;
  }
  const findings = Array.isArray(report.findings)
    ? report.findings.filter(
        (finding): finding is string =>
          typeof finding === "string" && finding.trim() !== "",
      )
    : [];
  return { verdict: report.verdict, findings };
}

/** Whether an outcome carries either a task `ending` or a non-task `status`. */
export function outcomeHasAnswer(outcome: Outcome | undefined): boolean {
  return outcome?.ending !== undefined || outcome?.status !== undefined;
}

/** Whether the outcome completed work normally: `integrate` or legacy `done`. */
export function outcomeCompleted(outcome: Outcome | undefined): boolean {
  if (!outcome) return false;
  if (outcome.ending !== undefined)
    return outcome.ending.ending === "integrate";
  return outcome.status === "done";
}

/** Whether the outcome stopped the task with a blocking/failing ending. */
export function outcomeFailedOrBlocked(outcome: Outcome | undefined): boolean {
  if (!outcome) return false;
  const ending = outcome.ending;
  if (ending !== undefined) {
    if (ending.ending === "do-not-integrate") return true;
    return (
      ending.ending === "no-commit" &&
      (ending.why === "blocked" || ending.why === "moot")
    );
  }
  return outcome.status === "blocked" || outcome.status === "failed";
}

/** The upscope remainder text on an integrate ending, if present. */
export function outcomeUpscope(
  outcome: Outcome | undefined,
): string | undefined {
  return outcome?.ending?.ending === "integrate"
    ? outcome.ending.upscope
    : undefined;
}

export function outcomeVerdictOf(
  outcome: Outcome | undefined,
): ReviewVerdict | undefined {
  return outcome?.verdict;
}

export function outcomeRequestsChanges(outcome: Outcome | undefined): boolean {
  return outcome?.verdict === "changes" || outcome?.verdict === "reject";
}

export function outcomeHasFindings(outcome: Outcome | undefined): boolean {
  return (outcome?.findings ?? []).some(
    (finding) => typeof finding === "string" && finding.trim().length > 0,
  );
}

/**
 * Removes the reviewer's dismiss mark from an outcome whose role is not
 * offered it, in place, and returns one advisory note per removed mark.
 */
export function dropUnofferedDismissals(
  outcome: Outcome,
  offers: boolean,
): string[] {
  if (offers) return [];
  return (outcome.concerns ?? []).flatMap((concern, index) => {
    if (concern.dismiss === undefined) return [];
    delete concern.dismiss;
    return [
      `invocation schema: $.concerns[${index}].dismiss: unexpected field`,
    ];
  });
}

export function formatSchemaIssues(error: z.ZodError): string[] {
  return error.issues.map(
    (issue) => `${jsonPathText(issue.path)}: ${issue.message}`,
  );
}

export function verdictFindings(
  kind: CheckKind,
  outcome: Outcome,
  turn: TurnFacts,
): string[] {
  if (kind.gate !== "verdict") return [];
  const completed = outcomeCompleted(outcome);
  const lastCall = turn.lastCall === true;
  const findings: string[] = [];
  if (!lastCall && outcome.ending?.ending === "do-not-integrate") {
    findings.push(
      'ending "do-not-integrate" is only available on the last review call: use ending "integrate" with verdict "changes"',
    );
  }
  if (!outcome.verdict && completed) {
    findings.push(
      "verdict is required on a completed review: approve | changes | reject",
    );
  }
  if (lastCall && outcome.verdict === "changes" && completed) {
    findings.push(
      'verdict "changes" is not available on the last review call: approve with concerns, or reject',
    );
  }
  if (
    kind.requiresFindingsForChanges &&
    outcome.verdict === "changes" &&
    completed &&
    !outcomeHasFindings(outcome)
  ) {
    findings.push("verdict changes needs at least one finding");
  }
  return findings;
}

export function qaFindings(
  kind: CheckKind,
  outcome: Outcome,
  turn: TurnFacts,
): string[] {
  if (kind.gate !== "qa") return [];
  const qa = qaReportOf(outcome);
  const completed = outcomeCompleted(outcome);
  const findings: string[] = [];
  if (!qa && completed) {
    findings.push(
      "qa verdict is required on a completed QA turn: accept | changes",
    );
  }
  if (qa?.verdict !== "changes" || !completed) return findings;
  if (qa.findings.length === 0) {
    findings.push("qa verdict changes needs at least one finding");
  }
  if (turn.lastCall === true) {
    findings.push(
      'qa verdict "changes" is not available on the last acceptance call: accept with concerns, or return no-commit/do-not-integrate',
    );
  }
  return findings;
}

export function knownDebtFindings(outcome: Outcome, turn: TurnFacts): string[] {
  const known = turn.knownDebts;
  if (!known || !outcome.debtClosed) return [];
  return outcome.debtClosed
    .filter((entry) => !known.has(entry.id))
    .map(
      (entry) =>
        `unknown debt id: ${entry.id}: no ingested debt concern has that id`,
    );
}

export function changeSummaryFindings(
  kind: CheckKind,
  outcome: Outcome,
  turn: TurnFacts,
): string[] {
  if (
    !kind.summarizesChanges ||
    turn.taskKind !== "development" ||
    !outcomeCompleted(outcome) ||
    !outcomeSchemaTakes(kind.schema, "changeSummary")
  ) {
    return [];
  }
  if (outcome.changeSummary?.trim()) return [];
  return [
    "changeSummary is required on a completed development implement or review outcome",
  ];
}
