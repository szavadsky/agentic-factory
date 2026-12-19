import type { Outcome } from "../../src/kernel/types.js";

/** Fully annotated intent shared by the intent-slug suites. */
export const INTENT = [
  "# Factory",
  "",
  "- [[KernelCore]] The kernel is deterministic.",
  "- [[ctxOnly:ModelEconomics]] Costs vary.",
  "",
  "## Status [[ctxOnly:StatusSection]]",
  "",
  "- [[StatusAndDashboard]] The dashboard renders rows.",
  "- [[StatusAndDashboard]] A repeated annotation stays first.",
].join("\n");

/** Delivery status with a row per slug `INTENT` annotates. */
export const COMPLETE_STATUS = [
  "- KernelCore — satisfied: src/kernel",
  "- StatusAndDashboard — satisfied: src/status",
].join("\n");

/** The done outcome an architect turn reports. */
export function archOutcome(): Outcome {
  return {
    status: "done",
    summary: "planned",
    concerns: [],
    forward: [],
    decision: "continue",
  };
}
