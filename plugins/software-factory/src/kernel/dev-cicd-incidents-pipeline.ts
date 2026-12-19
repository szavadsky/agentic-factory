/**
 * Pipeline verdicts over dev-raised CI/CD incidents: a `dev-pipeline`
 * record coalesces, owns or addresses the pending incident it adjudicates,
 * resolving the emergency repair task that owns a `cannot close` verdict.
 */

import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import type { Incident } from "./dev-cicd-incidents-types.js";
import type {
  CicdIncidentDisposition,
  CoalescedCicdConcern,
  StepRecord,
  TaskFile,
} from "./types.js";

export function ownedDisposition(
  inc: Incident,
  fields: Omit<CicdIncidentDisposition, "identity" | "source">,
): CicdIncidentDisposition {
  return { identity: inc.identity, source: inc.source, ...fields };
}

function repairTask(
  tasks: readonly TaskFile[],
  concernSeq: number,
): TaskFile | undefined {
  return tasks.find((task) => task.source === `cicd-concern ${concernSeq}`);
}

export function isGating(inc: Incident): boolean {
  return inc.kind === "failing" && inc.couldNotStart !== true;
}

function applyBlocking(inc: Incident): void {
  inc.blocking = isGating(inc) ? undefined : false;
}

function summaryRepairSlug(
  summary: string,
  tasks: readonly TaskFile[],
): string | undefined {
  const match = /; repair task (\S+)$/.exec(summary);
  if (!match) return undefined;
  const slug = match[1]!;
  return tasks.some((task) => task.slug === slug) ? slug : undefined;
}

function repairSlugForPipeline(
  inc: Incident,
  summary: string,
  pipelineSeq: number,
  tasks: readonly TaskFile[],
  landedAt: ReadonlyMap<string, number>,
  firstSeqBySlug: ReadonlyMap<string, number>,
  terminalSeqBySlug: ReadonlyMap<string, number>,
): string | undefined {
  const repairTasks = tasks.filter((task) => task.type === CICD_REPAIR_TYPE);
  let openSlug: string | undefined;
  let openFirstSeq = -Infinity;
  for (const task of repairTasks) {
    const firstSeq = firstSeqBySlug.get(task.slug);
    if (firstSeq === undefined || firstSeq >= pipelineSeq) continue;
    const terminalSeq = terminalSeqBySlug.get(task.slug);
    if (terminalSeq !== undefined && terminalSeq <= pipelineSeq) continue;
    if (firstSeq > openFirstSeq) {
      openFirstSeq = firstSeq;
      openSlug = task.slug;
    }
  }
  const candidates = [
    summaryRepairSlug(summary, tasks),
    repairTask(tasks, inc.concernSeq)?.slug,
    openSlug,
    repairTasks.length === 1 ? repairTasks[0]!.slug : undefined,
  ];
  for (const slug of candidates) {
    if (slug === undefined) continue;
    const landed = landedAt.get(slug);
    if (landed !== undefined && landed < pipelineSeq) continue;
    return slug;
  }
  return undefined;
}

export function dispositionLandedBefore(
  disposition: CicdIncidentDisposition | undefined,
  seq: number,
  landedAt: ReadonlyMap<string, number>,
): boolean {
  const slug = disposition?.slug;
  const landed = slug === undefined ? undefined : landedAt.get(slug);
  return landed !== undefined && landed < seq;
}

function pendingIncidentForPipeline(
  incidents: readonly Incident[],
  concernSeq: number,
): Incident | undefined {
  return incidents.find(
    (candidate) =>
      candidate.state === "pending" && candidate.raises.includes(concernSeq),
  );
}

function applyCoalescedPipeline(
  inc: Incident,
  coalesced: CoalescedCicdConcern[],
  rec: StepRecord,
  disposition: CicdIncidentDisposition,
  landedAt: ReadonlyMap<string, number>,
): void {
  // A repeat raised while its repair was pending is moot once the landing
  // record precedes this coalescing record; it must not become owned again.
  inc.state = dispositionLandedBefore(disposition, rec.seq, landedAt)
    ? "addressed"
    : "owned";
  inc.disposition = disposition;
  coalesced.push({
    seq: rec.seq,
    concernSeq: inc.concernSeq,
    slug: inc.slug,
    step: inc.step,
    source: inc.source,
    kind: inc.kind,
    summary: inc.summary,
    ...(inc.evidence ? { evidence: inc.evidence } : {}),
    disposition,
  });
}

function applyCannotClosePipeline(
  inc: Incident,
  rec: StepRecord,
  pipeline: NonNullable<StepRecord["cicdPipeline"]>,
  tasks: readonly TaskFile[],
  landedAt: ReadonlyMap<string, number>,
  firstSeqBySlug: ReadonlyMap<string, number>,
  terminalSeqBySlug: ReadonlyMap<string, number>,
): void {
  if (pipeline.couldNotStart !== true)
    inc.repairSlug =
      repairSlugForPipeline(
        inc,
        pipeline.summary,
        rec.seq,
        tasks,
        landedAt,
        firstSeqBySlug,
        terminalSeqBySlug,
      ) ?? inc.repairSlug;
  applyBlocking(inc);
}

function applyTemporaryWorkaroundPipeline(
  inc: Incident,
  rec: StepRecord,
  pipeline: NonNullable<StepRecord["cicdPipeline"]>,
  tasks: readonly TaskFile[],
  landedAt: ReadonlyMap<string, number>,
): void {
  const repairSlug =
    summaryRepairSlug(pipeline.summary, tasks) ??
    repairTask(tasks, inc.concernSeq)?.slug;
  const landedSeq =
    repairSlug !== undefined ? landedAt.get(repairSlug) : undefined;
  if (landedSeq !== undefined && landedSeq < rec.seq) {
    inc.state = "addressed";
    return;
  }
  inc.state = "owned";
  inc.disposition = ownedDisposition(inc, {
    kind: repairSlug ? "task" : "pipeline",
    seq: rec.seq,
    outcome: pipeline.outcome,
    worktree: pipeline.worktree,
    ...(repairSlug ? { slug: repairSlug } : {}),
  });
}

export function applyPipeline(
  incidents: Incident[],
  coalesced: CoalescedCicdConcern[],
  rec: StepRecord,
  tasks: readonly TaskFile[],
  landedAt: ReadonlyMap<string, number>,
  firstSeqBySlug: ReadonlyMap<string, number>,
  terminalSeqBySlug: ReadonlyMap<string, number>,
): void {
  const pipeline = rec.cicdPipeline;
  if (!pipeline) return;
  const inc = pendingIncidentForPipeline(incidents, pipeline.concernSeq);
  if (!inc) return;
  if (pipeline.coalesced) {
    applyCoalescedPipeline(inc, coalesced, rec, pipeline.coalesced, landedAt);
    return;
  }
  inc.pipelineSeq = rec.seq;
  inc.pipelineOutcome = pipeline.outcome;
  inc.pipelineSummary = pipeline.summary;
  inc.pipelineWorktree = pipeline.worktree;
  if (pipeline.couldNotStart === true) inc.couldNotStart = true;
  switch (pipeline.outcome) {
    case "cannot close":
      applyCannotClosePipeline(
        inc,
        rec,
        pipeline,
        tasks,
        landedAt,
        firstSeqBySlug,
        terminalSeqBySlug,
      );
      return;
    case "temporary workaround":
      applyTemporaryWorkaroundPipeline(inc, rec, pipeline, tasks, landedAt);
      return;
    default:
      inc.state = "addressed";
  }
}
