/**
 * Which of the PM's concern follow-ups wait for the tech lead's review before
 * they start, and which are exempt. Derived from records, so a restart gives
 * the same result and a review that did not run strands nothing.
 */

import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { deriveConcerns } from "./concern-dispositions.js";
import {
  resolveConcernRef,
  secondUpscopeConcernIds,
} from "./concern-identities.js";
import { concernProvenance } from "./concern-provenance.js";
import { followUpReviewVerdicts } from "./follow-up-review-verdicts.js";
import { planCheckProvenance, steerProvenance } from "./mailbox/routes.js";
import type { State, StepRecord, TaskFile, TaskStatus } from "./types.js";

export {
  followUpReviewVerdicts,
  followUpShrinkNote,
} from "./follow-up-review-verdicts.js";
const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "merged",
  "finished",
  "parked",
  "cancelled",
]);

/**
 * Resolves the cited concern ids of `task` against the derived concern map.
 * Returns the resolved derived concerns and which of them are second upscopes
 * in a chain.
 */
export function resolveTaskConcernKinds(
  task: Pick<TaskFile, "concerns">,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): {
  resolvedIds: string[];
  hasKnown: boolean;
  allUpscope: boolean;
  anySecondUpscope: boolean;
} {
  const cites = task.concerns ?? [];
  if (cites.length === 0) {
    return {
      resolvedIds: [],
      hasKnown: false,
      allUpscope: false,
      anySecondUpscope: false,
    };
  }
  const { concerns, aliases } = deriveConcerns(records, { tasks });
  const resolve = (ref: string) => resolveConcernRef(aliases, ref);
  const states = [...concerns.values()].map((derived) => ({ derived }));
  const secondIds = secondUpscopeConcernIds(states, tasks, resolve);
  const resolvedIds: string[] = [];
  let hasKnown = false;
  let allUpscope = true;
  let anySecondUpscope = false;
  for (const cite of cites) {
    for (const id of resolve(cite)) {
      resolvedIds.push(id);
      const found = concerns.get(id);
      if (!found) continue;
      hasKnown = true;
      if (found.kind !== "upscope") allUpscope = false;
      if (secondIds.has(id)) anySecondUpscope = true;
    }
  }
  return { resolvedIds, hasKnown, allUpscope, anySecondUpscope };
}

/**
 * The unique resolved concern ids for `task` when it is a first simple
 * upscope: the PM marked it with `simpleUpscope: true`, it cites known
 * `upscope` concern(s) only, and none of them is a second upscope in a
 * chain. Returns `[]` otherwise.
 */
export function simpleUpscopeConcernIds(
  task: Pick<TaskFile, "simpleUpscope" | "concerns">,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): string[] {
  if (task.simpleUpscope !== true) return [];
  const info = resolveTaskConcernKinds(task, tasks, records);
  if (!info.hasKnown || !info.allUpscope || info.anySecondUpscope) return [];
  return [...new Set(info.resolvedIds)];
}

/**
 * True only when the PM marked `task` with `simpleUpscope: true`, it cites
 * known `upscope` concern(s) only, and none of them is a second upscope in a
 * chain.
 */
export function isFirstSimpleUpscope(
  task: Pick<TaskFile, "simpleUpscope" | "concerns">,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): boolean {
  return simpleUpscopeConcernIds(task, tasks, records).length > 0;
}

/**
 * Whether `task` is a PM concern follow-up that must wait for tech-lead
 * judgement (or `not run`) before starting. Exempt: CI/CD repairs, tasks from
 * steers, the tech lead's own tasks, non-concern tasks, and a first upscope the
 * PM marked as simple.
 */
export function needsFollowUpReview(
  task: TaskFile,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): boolean {
  if (task.type === CICD_REPAIR_TYPE) return false;
  if (steerProvenance(task.source) !== undefined) return false;
  if (planCheckProvenance(task.source) !== undefined) return false;
  if (concernProvenance(task.source) === undefined) return false;
  if (isFirstSimpleUpscope(task, tasks, records)) return false;
  return true;
}

/**
 * All unstarted, non-terminal PM follow-up tasks still waiting for a tech lead
 * verdict (or `not run`). Sorted by slug so batches are deterministic.
 */
export function waitingFollowUps(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  state?: Pick<State, "tasks">,
): TaskFile[] {
  const verdicts = followUpReviewVerdicts(records);
  const startedSlugs = new Set(
    records
      .filter((rec) => rec.actor === "agent" && rec.slug !== undefined)
      .map((rec) => rec.slug!),
  );
  return tasks
    .filter((task) => {
      if (startedSlugs.has(task.slug)) return false;
      const status = state?.tasks[task.slug]?.status;
      if (status !== undefined && TERMINAL_STATUSES.has(status)) return false;
      if (verdicts.has(task.slug)) return false;
      return needsFollowUpReview(task, tasks, records);
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The set of slugs currently waiting for tech-lead follow-up judgement. */
export function waitingFollowUpSlugs(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  state?: Pick<State, "tasks">,
): Set<string> {
  return new Set(waitingFollowUps(tasks, records, state).map((t) => t.slug));
}
