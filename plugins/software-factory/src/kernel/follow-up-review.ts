/**
 * Follow-up review gating: which PM concern follow-ups wait for the plan
 * tech lead before dispatch, which are exempt, and the brief the tech lead judges
 * them from. Waiting and released are derived purely from records so restarts
 * give the exact same result and an outage (`not run`) strands nothing.
 */

import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { deriveConcerns } from "./concern-dispositions.js";
import {
  resolveConcernRef,
  secondUpscopeConcernIds,
} from "./concern-identities.js";
import { concernProvenance } from "./concern-provenance.js";
import {
  followUpReviewDrops,
  followUpReviewVerdicts,
} from "./follow-up-review-verdicts.js";
import { planCheckProvenance, steerProvenance } from "./mailbox/routes.js";
import { doneWhen } from "./task-material.js";
import type { State, StepRecord, TaskFile, TaskStatus } from "./types.js";

export {
  followUpReviewVerdicts,
  followUpShrinkNote,
} from "./follow-up-review-verdicts.js";
export {
  isMissingFollowUpReviewFinding,
  missingFollowUpReviewFinding,
} from "./plan-check-outcome.js";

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

function taskConcernIds(
  task: TaskFile,
  aliases: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const out = new Set<string>();
  for (const cite of task.concerns ?? []) {
    for (const id of resolveConcernRef(aliases, cite)) out.add(id);
  }
  return out;
}

interface BriefContext {
  tasks: readonly TaskFile[];
  concerns: ReadonlyMap<
    string,
    {
      kind: string;
      text: string;
      evidence?: string;
      source: string;
      raisers: readonly { slug?: string; step?: string }[];
    }
  >;
  aliases: ReadonlyMap<string, readonly string[]>;
  verdicts: ReadonlyMap<string, { action: string; reason: string }>;
  drops: ReadonlyMap<string, { seq: number; reason: string }>;
  state?: Pick<State, "tasks">;
}

function formatConcernLines(
  cited: ReadonlySet<string>,
  ctx: BriefContext,
): string[] {
  const lines: string[] = [];
  for (const id of cited) {
    const concern = ctx.concerns.get(id);
    if (!concern) {
      lines.push(`  concern ${id}: (not found in records)`);
      continue;
    }
    const evidence = concern.evidence ? ` (${concern.evidence})` : "";
    const raisers = concern.raisers
      .map((raiser) => raiser.slug ?? raiser.step ?? concern.source)
      .filter(Boolean)
      .join(", ");
    const suffix = raisers ? ` — raised by ${raisers}` : "";
    lines.push(
      `  concern ${id} [${concern.kind}]: ${concern.text}${evidence}${suffix}`,
    );
  }
  return lines;
}

function formatRelatedFollowUps(
  slug: string,
  cited: ReadonlySet<string>,
  ctx: BriefContext,
): string[] {
  const related = ctx.tasks
    .filter((other) => other.slug !== slug)
    .filter((other) => {
      const otherIds = taskConcernIds(other, ctx.aliases);
      return [...otherIds].some((id) => cited.has(id));
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  if (related.length === 0) return [];
  const lines = ["  earlier follow-ups on topic:"];
  for (const other of related) {
    const status =
      ctx.state?.tasks[other.slug]?.status ??
      (ctx.drops.has(other.slug) ? "dropped" : "open");
    const verdict = ctx.verdicts.get(other.slug);
    const verdictText = verdict
      ? `; tech lead: ${verdict.action} (${verdict.reason})`
      : "";
    lines.push(`    - ${other.slug} [${status}]${verdictText}`);
  }
  return lines;
}

function formatWaitingTaskBrief(task: TaskFile, ctx: BriefContext): string[] {
  const cited = taskConcernIds(task, ctx.aliases);
  const deps = task.deps.length > 0 ? task.deps.join(", ") : "none";
  const milestone = task.milestone ?? "none";
  const lines = [
    `- ${task.slug} (title: ${task.title}; type: ${task.type ?? task.kind}; milestone: ${milestone}; deps: ${deps}; source: ${task.source})`,
  ];
  const dw = doneWhen(task.body);
  if (dw) lines.push(`  done-when: ${dw}`);
  if (cited.size === 0) return lines;
  return [
    ...lines,
    ...formatConcernLines(cited, ctx),
    ...formatRelatedFollowUps(task.slug, cited, ctx),
  ];
}

/**
 * Formats every waiting follow-up task for the tech lead turn: the task's
 * metadata and done-when, the concern(s) it came out of, and earlier follow-ups
 * on the same concern/topic with their status and prior tech lead verdict.
 */
export function followUpReviewBrief(
  waiting: readonly TaskFile[],
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  state?: Pick<State, "tasks">,
): string {
  if (waiting.length === 0) return "none";
  const { concerns, aliases } = deriveConcerns(records, { tasks });
  const ctx: BriefContext = {
    tasks,
    concerns,
    aliases,
    verdicts: followUpReviewVerdicts(records),
    drops: followUpReviewDrops(records),
    state,
  };
  return waiting
    .flatMap((task) => formatWaitingTaskBrief(task, ctx))
    .join("\n");
}
