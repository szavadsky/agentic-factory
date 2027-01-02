/** Records and outcomes of the tech lead's execution review. */

import { EXECUTION_REVIEW_ORIGIN } from "../../src/kernel/execution-review-records.js";
import { TECH_LEAD_STEP } from "../../src/kernel/steps.js";
import type { Outcome, StepRecord } from "../../src/kernel/types.js";
import { rec } from "./helpers.js";
import { outcome } from "./test-env.js";

export function reviewOutcome(
  patch: NonNullable<Outcome["executionReview"]> = {
    decisions: [],
    concerns: [],
    consult: "none",
  },
): Outcome {
  return outcome({ summary: "reviewed", executionReview: patch });
}

export function reviewRecord(
  seq: number,
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: TECH_LEAD_STEP,
    planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
    ...patch,
  });
}
