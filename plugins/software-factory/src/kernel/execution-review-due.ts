/** Pure derivation of when the tech lead's execution review is due and fences dispatch. */

import { deriveConcerns } from "./concern-dispositions.js";
import { dispositionLeavesOpen } from "./concern-state.js";
import { openTask } from "./derive.js";
import {
  executionReviewApplied,
  executionReviewCancels,
  isCompletedExecutionReview,
  isExecutionReviewRecord,
  lastCompletedExecutionReview,
  lastEndedExecutionReview,
  lastLookSeq,
} from "./execution-review-records.js";
import { waitingFollowUps } from "./follow-up-review.js";
import type { Hold } from "./mailbox/types.js";
import { blockingRaisers, isFastPathConcern } from "./pm/holds.js";
import type {
  ExecutionReviewConfig,
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

export interface ExecutionReviewDueInput {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "tasks">;
  config?: ExecutionReviewConfig;
  holds?: readonly Hold[];
  flows?: Readonly<Record<string, FlowDefinition>>;
  /** Slugs an active steer hold withholds; waiting follow-ups are derived here. */
  held?: ReadonlySet<string>;
}

export interface ExecutionReviewDue {
  due: boolean;
  score: number;
  /** One line for the log naming why he was called. */
  cause?: string;
}

const ROUTE_SCRIPTS = new Set([
  "steer-routes",
  "stall-routes",
  "plan-check-routes",
]);

function sortedBySeq(records: readonly StepRecord[]): StepRecord[] {
  return [...records].sort((a, b) => a.seq - b.seq);
}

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

function milestoneCount(
  records: readonly StepRecord[],
  lastLook: number,
  input: ExecutionReviewDueInput,
): number {
  const cancels = executionReviewCancels(records);
  const endSeq = new Map<string, number>();
  for (const rec of records) {
    if (!rec.endedAt || rec.slug === undefined) continue;
    const terminal =
      rec.step === "park" ||
      (rec.step === "cancel" && rec.actor === "script") ||
      ((rec.step === "merge" || rec.step === "finish") && rec.ok === true);
    if (terminal)
      endSeq.set(rec.slug, Math.max(endSeq.get(rec.slug) ?? -1, rec.seq));
  }
  for (const [slug, cancel] of cancels)
    endSeq.set(slug, Math.max(endSeq.get(slug) ?? -1, cancel.seq));
  const milestones = new Map<string, TaskFile[]>();
  for (const task of input.tasks) {
    if (task.milestone === undefined) continue;
    const list = milestones.get(task.milestone) ?? [];
    list.push(task);
    milestones.set(task.milestone, list);
  }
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

function evaluate(input: ExecutionReviewDueInput): {
  due: boolean;
  score: number;
  waiting: string[];
  fast: string[];
  startable: boolean;
  cause?: string;
} {
  const records = sortedBySeq(input.records);
  const lastLook = lastLookSeq(records);
  const holds = input.holds ?? [];
  const derived = deriveConcerns(records, {
    tasks: input.tasks,
    holds,
    flows: input.flows,
  });
  const blocking = blockingRaisers(input.state);
  const named = (id: string, lastSeq: number) =>
    seenByReview(records, id, lastSeq);
  const waitingIds: string[] = [];
  const fastIds: string[] = [];
  const followUps = waitingFollowUps(input.tasks, records, input.state);
  for (const task of followUps) {
    waitingIds.push(task.slug);
    if (blocking.has(task.slug)) fastIds.push(task.slug);
  }
  const waitingContainers = new Set<string>();
  for (const concern of derived.concerns.values()) {
    if (concern.open === false || concern.kind === "debt") continue;
    const disposition = derived.dispositions.get(concern.id);
    if (!disposition || !dispositionLeavesOpen(disposition)) continue;
    const forHim =
      disposition.kind === "tech-lead" ||
      (disposition.kind === "architect" && disposition.reason === undefined);
    if (!forHim || named(concern.id, concern.lastSeq)) continue;
    waitingContainers.add(concern.id);
    waitingIds.push(concern.id);
    if (isFastPathConcern(concern, blocking)) fastIds.push(concern.id);
  }
  const config = input.config;
  let counts = { ended: 0, parked: 0, raised: 0, milestone: 0, derived: 0 };
  if (config && config.at > 0) {
    for (const rec of records) {
      if (rec.seq <= lastLook || !rec.endedAt || rec.actor !== "script")
        continue;
      if (rec.ok === true && (rec.step === "merge" || rec.step === "finish"))
        counts.ended += 1;
      else if (rec.step === "park" || rec.step === "cancel") counts.parked += 1;
    }
    counts.raised = waitingContainers.size;
    for (const concern of derived.concerns.values()) {
      if (concern.kind !== "upscope" || concern.open === false) continue;
      if (concern.lastSeq <= lastLook || waitingContainers.has(concern.id))
        continue;
      counts.raised += 1;
    }
    counts.milestone = milestoneCount(records, lastLook, input);
    for (let index = 0; index < records.length; index += 1) {
      const rec = records[index];
      if (rec === undefined || rec.seq <= lastLook) continue;
      if (isDerivePmTurn(records, index) && !afterBriefConsult(records, rec))
        counts.derived += 1;
    }
  }
  const score =
    config && config.at > 0
      ? counts.ended * config.ended +
        counts.parked * config.parked +
        counts.raised * config.raised +
        counts.milestone * config.milestone +
        counts.derived * config.derived
      : 0;
  const dueByScore =
    config !== undefined && config.at > 0 && score >= config.at;
  const waitingSlugs = new Set(followUps.map((task) => task.slug));
  const held = input.held ?? new Set<string>();
  const startable = input.tasks.some((task) => {
    const state = input.state.tasks[task.slug];
    if (!state || state.status !== "ready" || state.started === true)
      return false;
    if (task.onHold !== undefined || task.deferred !== undefined) return false;
    if (state.promote === true || task.promote === true) return false;
    return !waitingSlugs.has(task.slug) && !held.has(task.slug);
  });
  const dueAtOnce = waitingIds.length > 0 && (fastIds.length > 0 || !startable);
  const due = dueByScore || dueAtOnce;
  const cause = dueByScore
    ? `score ${score} of ${config?.at}`
    : dueAtOnce
      ? fastIds.length > 0
        ? `waits for the tech lead: ${fastIds.join(", ")}`
        : `waits for the tech lead: ${waitingIds.join(", ")}`
      : undefined;
  return { due, score, waiting: waitingIds, fast: fastIds, startable, cause };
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
  const records = sortedBySeq(input.records);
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
