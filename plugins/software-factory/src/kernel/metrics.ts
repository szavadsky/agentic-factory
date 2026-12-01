/** The metrics aggregation's public surface; recording and summing are split under `metrics/`. */

export type {
  AliasMetrics,
  AskRecoveryCounts,
  FrictionEntry,
  GoalMetrics,
  GroupMetrics,
  IncidentCounts,
  IterationMetrics,
  ModelMetrics,
  ParkMetrics,
  PlanReviewMarkCounts,
  RoleMetrics,
  SteerLatency,
  SteerLeg,
  ZeroEditCounts,
  ZeroEditParkMetrics,
} from "./metrics/types.js";
export {
  DEFAULT_ROLE_BY_STEP,
  costText,
  deriveLaunchKind,
  emptyGroup,
  launchKindOf,
  roleOf,
  recordGroups,
  recordModels,
  rolesByStep,
} from "./metrics/record.js";
export { recordCompactSpend } from "./metrics/compact-spend.js";
export { goalTotals } from "./metrics/goals.js";
export { iterationMetrics } from "./metrics/iteration.js";
export { medianMs, steerLatency, worstMs } from "./metrics/steers.js";
export { writeMetrics } from "./metrics/write.js";
export { costPerTask, isGateRecord } from "./metrics/totals.js";
