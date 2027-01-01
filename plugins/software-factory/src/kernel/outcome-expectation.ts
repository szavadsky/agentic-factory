/** The per-step contract a non-task delivered outcome owes beyond its schema. */

import { expectationField } from "./outcome.js";
import type {
  ExpectationOptions,
  OutcomeExpectation,
} from "./outcome-types.js";
import type { Outcome } from "./types.js";

/** A decision turn must decide. */
function requiredDecisionFindings(
  field: string | undefined,
  outcome: Outcome,
): string[] {
  if (field !== "decision" || outcome.decision) return [];
  return ["decision is required: continue | done | blocked"];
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

function taskEndingOnNonTaskFindings(
  outcome: Outcome,
  taskStep: boolean | undefined,
): string[] {
  if (taskStep !== false || outcome.ending === undefined) return [];
  return [
    "ending is only offered to task steps; non-task steps use status: done | blocked | failed",
  ];
}

/** Per-step contract the schema alone cannot express for kernel and architecture turns. */
export function validateExpectation(
  outcome: Outcome,
  expectation: OutcomeExpectation,
  opts: ExpectationOptions = {},
): string[] {
  const field = expectationField(expectation);
  return [
    ...requiredDecisionFindings(field, outcome),
    ...taskEndingOnNonTaskFindings(outcome, opts.taskStep),
    ...debtFindings(outcome, opts),
  ];
}
