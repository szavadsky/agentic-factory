/** One risk concern raised by a task turn, and the review turn that dismisses it. */

import type { StepRecord } from "../../src/kernel/types.js";
import { rec } from "./helpers.js";
import { outcome } from "./test-env.js";

export const TEXT = "the retry window drops head names";

export function raised(
  seq: number,
  slug: string,
  patch: Record<string, unknown> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "implement",
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: `${slug} shipped`,
      concerns: [
        {
          kind: "risk",
          text: TEXT,
          evidence: "src/retry.ts:10",
          ...patch,
        },
      ],
    }),
  });
}

export function reviewDismiss(
  seq: number,
  slug: string,
  patch: Record<string, unknown> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "review",
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "reviewed",
      verdict: "approve",
      concerns: [
        {
          kind: "risk",
          text: TEXT,
          dismiss: "immaterial",
          ...patch,
        },
      ],
    }),
  });
}
