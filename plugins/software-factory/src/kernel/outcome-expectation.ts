/** The per-step contract a delivered outcome owes beyond its schema. */

import { expectationField } from "./outcome.js";
import type {
  ExpectationOptions,
  OutcomeExpectation,
} from "./outcome-types.js";
import { qaReportOf } from "./qa.js";
import type { Outcome } from "./types.js";

/** A decision turn must decide. */
function requiredDecisionFindings(
  field: string | undefined,
  outcome: Outcome,
): string[] {
  if (field !== "decision" || outcome.decision) return [];
  return ["decision is required: continue | done | blocked"];
}

/** A completed review must carry a verdict, and its last call cannot request changes. */
function verdictFindings(
  field: string | undefined,
  outcome: Outcome,
  lastCall: boolean,
  requireFindingsForChanges: boolean,
): string[] {
  if (field !== "verdict") return [];
  const completed = outcome.status !== "failed" && outcome.status !== "blocked";
  const findings: string[] = [];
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
    requireFindingsForChanges &&
    outcome.verdict === "changes" &&
    completed &&
    !(outcome.findings ?? []).some((f) => f.trim().length > 0)
  ) {
    findings.push("verdict changes needs at least one finding");
  }
  return findings;
}

/** A completed QA turn must report a verdict with its findings. */
function qaFindings(
  field: string | undefined,
  outcome: Outcome,
  lastCall: boolean,
): string[] {
  if (field !== "qa") return [];
  const qa = qaReportOf(outcome);
  const completed = outcome.status !== "failed" && outcome.status !== "blocked";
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
  if (lastCall) {
    findings.push(
      'qa verdict "changes" is not available on the last acceptance call: accept with concerns, or return blocked/failed',
    );
  }
  return findings;
}

/** Closed debt ids must name an ingested, closable concern. */
function debtFindings(outcome: Outcome, opts: ExpectationOptions): string[] {
  const known = opts.knownDebts;
  if (!known || !outcome.debtClosed) return [];
  return outcome.debtClosed
    .filter((entry) => !known.has(entry.id))
    .map(
      (entry) =>
        `unknown debt id: ${entry.id}: no ingested debt concern has that id`,
    );
}

/** `concerns[].dismiss` is the reviewer's mark; no other role is offered it. */
export function offersDismiss(expectation: OutcomeExpectation): boolean {
  return expectation === "review";
}

/**
 * Removes the mark, in place, from an outcome whose role is not offered it, so
 * the concern is raised as if unmarked: a stray mark is noted, never refused.
 * Returns one note per removed mark, worded as the invocation-narrowing notes.
 */
export function dropUnofferedDismissals(
  outcome: Outcome,
  expectation: OutcomeExpectation,
): string[] {
  if (offersDismiss(expectation)) return [];
  return outcome.concerns.flatMap((concern, index) => {
    if (concern.dismiss === undefined) return [];
    delete concern.dismiss;
    return [
      `invocation schema: $.concerns[${index}].dismiss: unexpected field`,
    ];
  });
}

/** Completed development implement and review steps must carry a non-empty `changeSummary`. */
function changeSummaryFindings(
  outcome: Outcome,
  requireChangeSummary: boolean | undefined,
): string[] {
  if (!requireChangeSummary || outcome.status !== "done") return [];
  if (outcome.changeSummary?.trim()) return [];
  return [
    "changeSummary is required on a completed development implement or review outcome",
  ];
}

function upscopeFindings(
  outcome: Outcome,
  asked: boolean | undefined,
): string[] {
  if (asked !== false || outcome.upscope === undefined) return [];
  return ["upscope is not asked of this turn; remove the field"];
}

function upscopeStatusFindings(
  outcome: Outcome,
  taskStep: boolean | undefined,
): string[] {
  if (taskStep !== false || outcome.status !== "upscope") return [];
  return [
    "status upscope is not offered to a turn without a task; use done, blocked or failed",
  ];
}

/** Per-step contract the schema alone cannot express. */
export function validateExpectation(
  outcome: Outcome,
  expectation: OutcomeExpectation,
  opts: ExpectationOptions = {},
): string[] {
  const field = expectationField(expectation);
  const lastCall = opts.lastCall === true;
  return [
    ...requiredDecisionFindings(field, outcome),
    ...verdictFindings(
      field,
      outcome,
      lastCall,
      opts.requireFindingsForChanges === true,
    ),
    ...qaFindings(field, outcome, lastCall),
    ...upscopeStatusFindings(outcome, opts.taskStep),
    ...upscopeFindings(outcome, opts.standaloneUpscope),
    ...debtFindings(outcome, opts),
    ...changeSummaryFindings(outcome, opts.requireChangeSummary),
  ];
}
