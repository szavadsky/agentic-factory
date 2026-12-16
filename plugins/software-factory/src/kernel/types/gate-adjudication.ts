/** Confirmed gate adjudication schema and type (FlakyGateFailure). */

import { z } from "zod";

/** How a reviewer, adjudicator or decider judged one red gate on the task's tree (FlakyGateFailure). */
const GATE_ADJUDICATION_DISPOSITIONS = [
  "flaky",
  "pre-existing",
  "unrelated",
  "broken-by-task",
] as const;

/** One confirmed judgement of a red gate; anything but `broken-by-task` lets the task merge past it. */
export const gateAdjudicationSchema = z
  .object({
    gate: z
      .string()
      .min(1)
      .describe("gate id as the gate result names it, e.g. tests or lint"),
    test: z
      .string()
      .min(1)
      .optional()
      .describe(
        "the failing test file or check this covers; absent covers the whole gate",
      ),
    disposition: z
      .enum(GATE_ADJUDICATION_DISPOSITIONS)
      .describe(
        "flaky (passes on retry or fails only under load) | pre-existing (same failure on the base) | unrelated (fails outside anything the diff touches) | broken-by-task",
      ),
    evidence: z
      .string()
      .min(1)
      .describe(
        "why: the base result, the passing retry, or why the diff cannot reach the failure",
      ),
  })
  .strict();
export type GateAdjudication = z.infer<typeof gateAdjudicationSchema>;
