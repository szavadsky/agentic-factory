/** The boundary pack's plan-check evidence: the goal's report and each drained epic's own. */
import { formatCause } from "./cause.js";
import type { ContextPackInput } from "./context-pack.js";
import type { DrainedEpic } from "./dispatch-types.js";
import { latestPlanCheck } from "./plan-check.js";
import type { StepRecord } from "./types.js";

export function packPlanChecks(
  records: StepRecord[],
  drained: readonly DrainedEpic[] = [],
): Pick<ContextPackInput, "planCheck" | "epicPlanChecks"> {
  const planCheck = latestPlanCheck(records);
  if (drained.length === 0) return { planCheck };
  return {
    planCheck,
    epicPlanChecks: drained.map(({ epic, cause }) => {
      const check = latestPlanCheck(records, epic);
      return { epic, cause: formatCause(cause), ...(check ? { check } : {}) };
    }),
  };
}
