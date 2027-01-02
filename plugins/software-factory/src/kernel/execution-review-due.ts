/** Pure derivation of when the tech lead's execution review is due and fences dispatch. */

import { deriveConcerns } from "./concern-dispositions.js";
import { dispositionLeavesOpen } from "./concern-state.js";
import { openTask } from "./derive.js";
import type {
  ConcernDisposition,
  DerivedConcern,
} from "./concern-disposition-types.js";
import {
  executionReviewApplied,
  executionReviewCancels,
  isCompletedExecutionReview,
  isExecutionReviewRecord,
  lastCompletedExecutionReview,
  lastEndedExecutionReview,
  lastLookSeq,
} from "./execution-review-records.js";
import type {
  ExecutionReviewDue,
  ExecutionReviewDueInput,
} from "./execution-review-types.js";
import { waitingFollowUps } from "./follow-up-review.js";
import { blockingRaisers, isFastPathConcern } from "./pm/holds.js";
import { bySeq } from "./record-time.js";
import type { ExecutionReviewConfig, StepRecord, TaskFile } from "./types.js";

export type {
  ExecutionReviewDue,
  ExecutionReviewDueInput,
} from "./execution-review-types.js";

const ROUTE_SCRIPTS = new Set([
  "steer-routes",
  "stall-routes",
  "plan-check-routes",
]);

function isDerivePmTurn(
  records: readonly StepRecord[],
  index: number,
): boolean {
  const rec = records[index];
  if (
    rec === undefined ||
    rec.actor !== "agent" ||
    rec.step !== "pm" ||
    rec.slug !== undefined ||
    rec.endedAt === undefined ||
    rec.outcome?.status !== "done"
  )
    return false;
  const outcome = rec.outcome;
  if (
    outcome.steerRoutes !== undefined ||
    outcome.stallRoutes !== undefined ||
    outcome.planCheckRoutes !== undefined
  )
    return false;
  for (let next = index + 1; next < records.length; next += 1) {
    const following = records[next];
    if (following === undefined) break;
    if (following.actor === "agent" && following.step === "pm") break;
    if (following.actor === "agent" && following.step === "architect") break;
    if (ROUTE_SCRIPTS.has(following.step)) return false;
    if (
      following.step === "pm-validate" &&
      (following.pmItems === undefined || following.pmItems.length === 0)
    )
      return false;
  }
  return true;
}

function afterBriefConsult(
  records: readonly StepRecord[],
  rec: StepRecord,
): boolean {
  const architect = records
    .filter(
      (candidate) =>
        candidate.seq < rec.seq &&
        candidate.endedAt !== undefined &&
        candidate.actor === "agent" &&
        candidate.step === "architect",
    )
    .at(-1);
  return architect?.launchReason === "consult";
}

function isTerminalRecord(rec: StepRecord): boolean {
  if (!rec.endedAt || rec.slug === undefined) return false;
  if (rec.step === "park") return true;
  if (rec.step === "cancel") return rec.actor === "script";
  return (rec.step === "merge" || rec.step === "finish") && rec.ok === true;
}

function endSeqs(
  records: readonly StepRecord[],
  cancels: ReturnType<typeof executionReviewCancels>,
): Map<string, number> {
  const endSeq = new Map<string, number>();
  for (const rec of records) {
    if (!isTerminalRecord(rec) || rec.slug === undefined) continue;
    endSeq.set(rec.slug, Math.max(endSeq.get(rec.slug) ?? -1, rec.seq));
  }
  for (const [slug, cancel] of cancels)
    endSeq.set(slug, Math.max(endSeq.get(slug) ?? -1, cancel.seq));
  return endSeq;
}

function tasksByMilestone(tasks: readonly TaskFile[]): Map<string, TaskFile[]> {
  const milestones = new Map<string, TaskFile[]>();
  for (const task of tasks) {
    if (task.milestone === undefined) continue;
    const list = milestones.get(task.milestone) ?? [];
    list.push(task);
    milestones.set(task.milestone, list);
  }
  return milestones;
}

function countEndedMilestones(
  input: ExecutionReviewDueInput,
  milestones: Map<string, TaskFile[]>,
  endSeq: Map<string, number>,
  lastLook: number,
): number {
  let count = 0;
  for (const members of milestones.values()) {
    const active = members.filter(
      (task) =>
        task.deferred === undefined || !openTask(input.state.tasks[task.slug]),
    );
    if (active.length === 0) continue;
    if (active.some((task) => openTask(input.state.tasks[task.slug]))) continue;
    const latest = Math.max(
      ...active.map((task) => endSeq.get(task.slug) ?? -1),
    );
    if (latest > lastLook) count += 1;
  }
  return count;
}

function milestoneCount(
  records: readonly StepRecord[],
  lastLook: number,
  input: ExecutionReviewDueInput,
): number {
  const endSeq = endSeqs(records, executionReviewCancels(records));
  return countEndedMilestones(
    input,
    tasksByMilestone(input.tasks),
    endSeq,
    lastLook,
  );
}

function seenByReview(
  records: readonly StepRecord[],
  id: string,
  lastSeq: number,
): boolean {
  const completed = lastCompletedExecutionReview(records);
  if (
    completed?.outcome?.executionReview?.concerns.some(
      (entry) => entry.id === id,
    )
  )
    return true;
  const last = lastEndedExecutionReview(records);
  return (
    last !== undefined &&
    !isCompletedExecutionReview(last) &&
    last.seq > lastSeq
  );
}

function dispositionForHim(
  disposition: ConcernDisposition | undefined,
): boolean {
  if (disposition === undefined) return false;
  return (
    disposition.kind === "tech-lead" ||
    (disposition.kind === "architect" && disposition.reason === undefined)
  );
}

function openConcernNeedsHim(
  concern: DerivedConcern,
  disposition: ConcernDisposition | undefined,
  records: readonly StepRecord[],
): boolean {
  if (concern.open === false || concern.kind === "debt") return false;
  if (disposition === undefined || !dispositionLeavesOpen(disposition))
    return false;
  if (!dispositionForHim(disposition)) return false;
  return !seenByReview(records, concern.id, concern.lastSeq);
}

function collectWaiting(
  input: ExecutionReviewDueInput,
  records: readonly StepRecord[],
  derived: ReturnType<typeof deriveConcerns>,
  blocking: ReadonlySet<string>,
): {
  waitingIds: string[];
  fastIds: string[];
  waitingContainers: Set<string>;
} {
  const waitingIds: string[] = [];
  const fastIds: string[] = [];
  const waitingContainers = new Set<string>();
  for (const task of waitingFollowUps(input.tasks, records, input.state)) {
    waitingIds.push(task.slug);
    if (blocking.has(task.slug)) fastIds.push(task.slug);
  }
  for (const concern of derived.concerns.values()) {
    const disposition = derived.dispositions.get(concern.id);
    if (!openConcernNeedsHim(concern, disposition, records)) continue;
    waitingContainers.add(concern.id);
    waitingIds.push(concern.id);
    if (isFastPathConcern(concern, blocking)) fastIds.push(concern.id);
  }
  return { waitingIds, fastIds, waitingContainers };
}

function countEndedEndings(
  records: readonly StepRecord[],
  lastLook: number,
): { ended: number; parked: number } {
  let ended = 0;
  let parked = 0;
  for (const rec of records) {
    if (rec.seq <= lastLook || !rec.endedAt || rec.actor !== "script") continue;
    if (rec.ok === true && (rec.step === "merge" || rec.step === "finish"))
      ended += 1;
    else if (rec.step === "park" || rec.step === "cancel") parked += 1;
  }
  return { ended, parked };
}

function countRaised(
  derived: ReturnType<typeof deriveConcerns>,
  lastLook: number,
  waitingContainers: ReadonlySet<string>,
): number {
  let raised = waitingContainers.size;
  for (const concern of derived.concerns.values()) {
    if (concern.kind !== "upscope" || concern.open === false) continue;
    if (concern.lastSeq <= lastLook || waitingContainers.has(concern.id))
      continue;
    raised += 1;
  }
  return raised;
}

function countDerived(
  records: readonly StepRecord[],
  lastLook: number,
): number {
  let derived = 0;
  for (let index = 0; index < records.length; index += 1) {
    const rec = records[index];
    if (rec === undefined || rec.seq <= lastLook) continue;
    if (isDerivePmTurn(records, index) && !afterBriefConsult(records, rec))
      derived += 1;
  }
  return derived;
}

function scoreEvents(
  input: ExecutionReviewDueInput,
  records: readonly StepRecord[],
  lastLook: number,
  derived: ReturnType<typeof deriveConcerns>,
  waitingContainers: ReadonlySet<string>,
): {
  ended: number;
  parked: number;
  raised: number;
  milestone: number;
  derived: number;
} {
  const config = input.config;
  if (config === undefined || config.at <= 0)
    return { ended: 0, parked: 0, raised: 0, milestone: 0, derived: 0 };
  const { ended, parked } = countEndedEndings(records, lastLook);
  return {
    ended,
    parked,
    raised: countRaised(derived, lastLook, waitingContainers),
    milestone: milestoneCount(records, lastLook, input),
    derived: countDerived(records, lastLook),
  };
}

function scoreOf(
  config: ExecutionReviewConfig | undefined,
  counts: {
    ended: number;
    parked: number;
    raised: number;
    milestone: number;
    derived: number;
  },
): number {
  if (config === undefined || config.at <= 0) return 0;
  return (
    counts.ended * config.ended +
    counts.parked * config.parked +
    counts.raised * config.raised +
    counts.milestone * config.milestone +
    counts.derived * config.derived
  );
}

function taskStartable(
  task: TaskFile,
  input: ExecutionReviewDueInput,
  waitingSlugs: ReadonlySet<string>,
  held: ReadonlySet<string>,
): boolean {
  const taskState = input.state.tasks[task.slug];
  if (!taskState || taskState.status !== "ready" || taskState.started === true)
    return false;
  if (task.onHold !== undefined || task.deferred !== undefined) return false;
  if (taskState.promote === true || task.promote === true) return false;
  return !waitingSlugs.has(task.slug) && !held.has(task.slug);
}

function hasStartableTask(
  input: ExecutionReviewDueInput,
  waitingSlugs: ReadonlySet<string>,
  held: ReadonlySet<string>,
): boolean {
  return input.tasks.some((task) =>
    taskStartable(task, input, waitingSlugs, held),
  );
}

function dueCause(
  dueByScore: boolean,
  score: number,
  config: ExecutionReviewConfig | undefined,
  dueAtOnce: boolean,
  fastIds: readonly string[],
  waitingIds: readonly string[],
): string | undefined {
  if (dueByScore) return `score ${score} of ${config?.at}`;
  if (!dueAtOnce) return undefined;
  return `waits for the tech lead: ${(fastIds.length > 0 ? fastIds : waitingIds).join(", ")}`;
}

function evaluate(input: ExecutionReviewDueInput): {
  due: boolean;
  score: number;
  waiting: string[];
  fast: string[];
  startable: boolean;
  cause?: string;
} {
  const records = [...input.records].sort(bySeq);
  const lastLook = lastLookSeq(records);
  const derived = deriveConcerns(records, {
    tasks: input.tasks,
    holds: input.holds ?? [],
    flows: input.flows,
  });
  const waiting = collectWaiting(
    input,
    records,
    derived,
    blockingRaisers(input.state),
  );
  const config = input.config;
  const counts = scoreEvents(
    input,
    records,
    lastLook,
    derived,
    waiting.waitingContainers,
  );
  const score = scoreOf(config, counts);
  const at = config?.at ?? 0;
  const dueByScore = at > 0 && score >= at;
  const waitingSlugs = new Set(waiting.waitingIds);
  const held = input.held ?? new Set<string>();
  const startable = hasStartableTask(input, waitingSlugs, held);
  const dueAtOnce =
    waiting.waitingIds.length > 0 && (waiting.fastIds.length > 0 || !startable);
  const due = dueByScore || dueAtOnce;
  const cause = dueCause(
    dueByScore,
    score,
    config,
    dueAtOnce,
    waiting.fastIds,
    waiting.waitingIds,
  );
  return {
    due,
    score,
    waiting: waiting.waitingIds,
    fast: waiting.fastIds,
    startable,
    ...(cause ? { cause } : {}),
  };
}

export function executionReviewDue(
  input: ExecutionReviewDueInput,
): ExecutionReviewDue {
  const { due, score, cause } = evaluate(input);
  return { due, score, ...(cause ? { cause } : {}) };
}

/**
 * True from the moment a review is due (or its accepted record is not yet
 * applied) until it is applied or recorded as not run.
 */
export function executionReviewFence(input: ExecutionReviewDueInput): boolean {
  const records = [...input.records].sort(bySeq);
  if (
    records.some(
      (rec) => isExecutionReviewRecord(rec) && rec.endedAt === undefined,
    )
  )
    return true;
  const last = lastEndedExecutionReview(records);
  if (
    last !== undefined &&
    isCompletedExecutionReview(last) &&
    !executionReviewApplied(records, last)
  )
    return true;
  return evaluate(input).due;
}
