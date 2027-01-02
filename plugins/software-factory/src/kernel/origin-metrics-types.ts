/** Task origins and summon triggers: the vocabulary status.json names. */

import { ARCHITECT_REASONS } from "./types.js";

/**
 * Where a task came from. The classifier checks them first match wins: a
 * plan bullet beats provenance, provenance beats the milestone fallback.
 */
export const TASK_ORIGINS = [
  "architect-bullet",
  "pm-follow-up",
  "plan-check-new",
  "plan-check-rework",
  "stall",
  "steer",
  "pm-derive",
] as const;
export type TaskOrigin = (typeof TASK_ORIGINS)[number];

/**
 * An architect record that predates the trigger stamp, or carries a foreign
 * value.
 */
export const SUMMON_UNKNOWN = "unknown" as const;

/** Every summon bucket status.json names: each consult reason, plus unknown. */
export const SUMMON_TRIGGERS = [...ARCHITECT_REASONS, SUMMON_UNKNOWN] as const;
export type SummonTrigger = (typeof SUMMON_TRIGGERS)[number];

/** The plan bullet slugs and milestone slugs one origin pass reads. */
export interface OriginPlanSets {
  bullets: ReadonlySet<string>;
  milestones: ReadonlySet<string>;
}
