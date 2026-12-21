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
    gate: z.string().min(1),
    test: z.string().min(1).optional(),
    disposition: z.enum(GATE_ADJUDICATION_DISPOSITIONS),
    evidence: z.string().min(1),
  })
  .strict();
export type GateAdjudication = z.infer<typeof gateAdjudicationSchema>;
