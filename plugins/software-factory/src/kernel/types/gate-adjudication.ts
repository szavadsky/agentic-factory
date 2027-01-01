/** Confirmed gate adjudication schema and type (FlakyGateFailure). */

import { z } from "zod";

/** How a reviewer, adjudicator or settler judged one red gate on the task's tree (FlakyGateFailure). */
export const GATE_ADJUDICATION_DISPOSITIONS = [
  "flaky",
  "pre-existing",
  "unrelated",
  "wrong-rule",
  "rule-wrong",
  "broken-by-task",
] as const;

/** One confirmed judgement of a red gate; anything but `broken-by-task` lets the task merge past it. `wrong-rule` clears alone, but may not clear forbidden import/license gates and opens a narrowing repair. */
export const gateAdjudicationSchema = z
  .object({
    gate: z.string().min(1),
    test: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    disposition: z.enum(GATE_ADJUDICATION_DISPOSITIONS),
    evidence: z.string().min(1),
  })
  .strict();
export type GateAdjudication = z.infer<typeof gateAdjudicationSchema>;
