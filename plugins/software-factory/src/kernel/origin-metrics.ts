/**
 * Task origins and architect summons: the two count maps status.json carries
 * and the iteration summary renders, so the role is judged directionally.
 * Origins derive from task `source`/`base`/`milestone` plus the plans on disk;
 * summons group architect records by the trigger the consult stamped.
 */
import {
  concernProvenance,
  planCheckProvenance,
  stallProvenance,
  steerProvenance,
} from "./mailbox.js";
import {
  SUMMON_TRIGGERS,
  SUMMON_UNKNOWN,
  TASK_ORIGINS,
} from "./origin-metrics-types.js";
import type {
  OriginPlanSets,
  SummonTrigger,
  TaskOrigin,
} from "./origin-metrics-types.js";
import { planBullets, planMilestones } from "./plan-file.js";
import type { PlanDocument } from "./plan-file-types.js";
import type { ArtifactStore, StepRecord, TaskFile } from "./types.js";

/** Every bullet and milestone slug across the given plans; absent plans read as empty. */
export function originPlanSets(
  plans: readonly PlanDocument[] | undefined,
): OriginPlanSets {
  const bullets = new Set<string>();
  const milestones = new Set<string>();
  for (const plan of plans ?? []) {
    for (const slug of planBullets(plan.text).keys()) bullets.add(slug);
    for (const slug of planMilestones(plan.text).keys()) milestones.add(slug);
  }
  return { bullets, milestones };
}

/**
 * Whether a task source names a milestone heading: its last `/` segment is a
 * milestone slug (`plan / m1-shape`, or the bare `m1-shape`).
 */
function sourceNamesMilestone(
  source: string,
  milestones: ReadonlySet<string>,
): boolean {
  const last = source.split("/").at(-1)?.trim().replace(/^`|`$/g, "") ?? "";
  return last !== "" && milestones.has(last);
}

/**
 * One task's origin, first match wins: a plan bullet beats every provenance
 * prefix, `plan-check:` splits on `base`, and the milestone fallback closes.
 * Below every rule (no provenance, no milestone, no bullet on disk — a plan
 * edited since the derive) counts as PM-derived, the mapping's otherwise.
 */
export function taskOrigin(
  task: Pick<TaskFile, "slug" | "source" | "base" | "milestone">,
  sets: OriginPlanSets,
): TaskOrigin {
  if (sets.bullets.has(task.slug)) return "architect-bullet";
  if (concernProvenance(task.source) !== undefined) return "pm-follow-up";
  if (planCheckProvenance(task.source) !== undefined) {
    return task.base === undefined ? "checker-new" : "checker-rework";
  }
  if (stallProvenance(task.source) !== undefined) return "stall";
  if (steerProvenance(task.source) !== undefined) return "steer";
  if (
    task.milestone !== undefined ||
    sourceNamesMilestone(task.source, sets.milestones)
  ) {
    return "pm-derive";
  }
  return "pm-derive";
}

/** Every task counted by origin; zero-filled, so the map always names all origins. */
export function countOrigins(
  tasks: readonly TaskFile[],
  plans?: readonly PlanDocument[],
): Record<TaskOrigin, number> {
  const sets = originPlanSets(plans);
  const counts = Object.fromEntries(
    TASK_ORIGINS.map((origin) => [origin, 0]),
  ) as Record<TaskOrigin, number>;
  for (const task of tasks) counts[taskOrigin(task, sets)] += 1;
  return counts;
}

/** One architect record's summon bucket; an absent or foreign value reads as unknown. */
function summonTrigger(
  record: Pick<StepRecord, "launchReason">,
): SummonTrigger {
  const reason: string = record.launchReason ?? SUMMON_UNKNOWN;
  return (SUMMON_TRIGGERS as readonly string[]).includes(reason)
    ? (reason as SummonTrigger)
    : SUMMON_UNKNOWN;
}

/**
 * Every top-level architect record counted by its stamped trigger; zero-filled.
 * Subarchitect and compact records are epic work, not consults, and stay out.
 */
export function countSummons(
  records: readonly StepRecord[],
): Record<SummonTrigger, number> {
  const counts = Object.fromEntries(
    SUMMON_TRIGGERS.map((trigger) => [trigger, 0]),
  ) as Record<SummonTrigger, number>;
  for (const record of records) {
    if (record.step !== "architect") continue;
    counts[summonTrigger(record)] += 1;
  }
  return counts;
}

/** Every plan file on disk with its text; a file vanishing mid-read counts as empty. */
export async function readPlanDocuments(
  store: Pick<ArtifactStore, "plans">,
): Promise<PlanDocument[]> {
  const files = store.plans.filesOnDisk();
  return Promise.all(
    files.map(async (file) => ({
      rel: file.rel,
      text: (await store.plans.read(file.scope)) ?? "",
    })),
  );
}
