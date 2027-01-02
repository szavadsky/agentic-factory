/**
 * Task-flow concern gate for the PM queue: a concern raised anywhere in a task
 * flow waits until its downstream filters answer at the task's current
 * revision, or the task ends. Gating problems, `moot` endings, non-agent
 * records and tasks without a downstream filter step go at once.
 */

import type { DerivedConcern } from "../concern-disposition-types.js";
import { derive } from "../derive.js";
import { gatingCicdConcerns } from "../dev-gating.js";
import { bySeq } from "../record-time.js";
import { agentSteps } from "../review.js";
import type {
  FlowDefinition,
  FlowStep,
  StepRecord,
  TaskFile,
} from "../types.js";

function isMootEnding(rec: StepRecord): boolean {
  return (
    rec.outcome?.ending?.ending === "no-commit" &&
    rec.outcome.ending.why === "moot"
  );
}

function isFilterAnswer(
  rec: StepRecord,
  stepId: string,
  afterSeq: number,
  revision: number,
): boolean {
  return (
    rec.step === stepId &&
    rec.seq > afterSeq &&
    (rec.revision ?? 0) === revision &&
    rec.actor === "agent" &&
    rec.endedAt !== undefined &&
    rec.outcome !== undefined &&
    rec.stop?.kind !== "truncated"
  );
}

interface TaskFlowSnapshot {
  records: StepRecord[];
  ended: boolean;
  phase: string;
}

function downstreamFilters(
  flow: FlowDefinition,
  raiseStep: string,
): { reviews: FlowStep[]; adjudicators: FlowStep[] } | undefined {
  const steps = agentSteps(flow);
  const raiserIdx = steps.findIndex((step) => step.id === raiseStep);
  if (raiserIdx < 0) return undefined;
  const after = steps.slice(raiserIdx + 1);
  const reviews = after.filter((step) => step.review === true);
  const adjudicators = after.filter((step) => step.adjudicate !== undefined);
  if (reviews.length === 0 && adjudicators.length === 0) return undefined;
  return { reviews, adjudicators };
}

function clearedFilters(
  snapshot: TaskFlowSnapshot,
  filters: { reviews: FlowStep[]; adjudicators: FlowStep[] },
  afterSeq: number,
  revision: number,
): boolean {
  if (snapshot.ended) return true;
  if (filters.reviews.length > 0) {
    const lastReviewId = filters.reviews[filters.reviews.length - 1]!.id;
    const reviewAnswered = snapshot.records.some((rec) =>
      isFilterAnswer(rec, lastReviewId, afterSeq, revision),
    );
    if (!reviewAnswered) return false;
  }
  // An adjudicator runs conditionally (changes / validate findings); wait
  // for it only when the reducer actually routed the task there.
  const routedAdjudicator = filters.adjudicators.find(
    (step) => step.id === snapshot.phase,
  );
  if (!routedAdjudicator) return true;
  return snapshot.records.some((rec) =>
    isFilterAnswer(rec, routedAdjudicator.id, afterSeq, revision),
  );
}

/**
 * Builds a reusable predicate that reports whether a derived concern has
 * cleared its raising task's filtering step (or the task ended, or the concern
 * is gating or `moot`). A concern with multiple raises is offered as soon as
 * any raise is released.
 */
export function createPmConcernGate(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  flows: Readonly<Record<string, FlowDefinition>> = {},
): (concern: DerivedConcern | undefined) => boolean {
  if (!tasks || tasks.length === 0) return () => true;

  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  const recordsBySeq = new Map<number, StepRecord>();
  const recordsBySlug = new Map<string, StepRecord[]>();
  for (const rec of records) {
    recordsBySeq.set(rec.seq, rec);
    if (rec.slug === undefined) continue;
    const list = recordsBySlug.get(rec.slug);
    if (list) list.push(rec);
    else recordsBySlug.set(rec.slug, [rec]);
  }

  const gatingIds = gatingCicdConcerns(records);
  const snapshots = new Map<string, TaskFlowSnapshot>();

  const snapshotOf = (
    slug: string,
    task: TaskFile,
    flow: FlowDefinition,
  ): TaskFlowSnapshot => {
    const cached = snapshots.get(slug);
    if (cached) return cached;
    const sorted = (recordsBySlug.get(slug) ?? []).slice().sort(bySeq);
    const derived = derive([task], sorted, { [task.flow]: flow }).tasks[slug];
    const ended =
      derived === undefined ||
      derived.park !== undefined ||
      derived.status === "merged" ||
      derived.status === "finished" ||
      derived.status === "parked" ||
      derived.status === "cancelled";
    const snapshot: TaskFlowSnapshot = {
      records: sorted,
      ended,
      phase: derived?.phase ?? "done",
    };
    snapshots.set(slug, snapshot);
    return snapshot;
  };

  const raiseReady = (seq: number, slug: string | undefined): boolean => {
    if (slug === undefined) return true;
    const task = tasksBySlug.get(slug);
    const flow = task && flows[task.flow];
    const raiseRec = recordsBySeq.get(seq);
    if (!task || !flow || !raiseRec) return true;
    if (raiseRec.actor !== "agent" || isMootEnding(raiseRec)) return true;

    const taskRev = task.revision ?? 0;
    // An earlier revision already ended (parked) before the amend bumped it.
    if ((raiseRec.revision ?? 0) < taskRev) return true;

    const filters = downstreamFilters(flow, raiseRec.step);
    if (!filters) return true;

    return clearedFilters(
      snapshotOf(slug, task, flow),
      filters,
      raiseRec.seq,
      taskRev,
    );
  };

  return (concern) => {
    if (!concern || concern.raisers.length === 0) return true;
    if (gatingIds.has(concern.id)) return true;
    return concern.raisers.some((raiser) =>
      raiseReady(raiser.seq, raiser.slug),
    );
  };
}
