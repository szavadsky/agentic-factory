/**
 * Dev-raised CI/CD incidents: one pending queue over the raise, pipeline and
 * cicd-escalation records. Identity is the shared concern identity (kind + normalized
 * summary) plus the evidence key, so an exact repeat of an owned incident is
 * one incident while new evidence and distinct reports stay separate. A
 * repeat of an owned incident is a pending raise carrying that disposition;
 * the pipeline admission coalesces it without running. A `cannot close`
 * verdict stays pending on its emergency repair task until it lands or a
 * cicd-escalation record owns the incident.
 */

import type { CheckResult } from "../core/checks/types.js";
import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import { taskLandedMaps } from "./concern-identities.js";
import {
  DEV_PIPELINE_STEP,
  type DevCicdGateCatalog,
} from "./dev-cicd-types.js";
import { resolveDevCicdGateName } from "./gate-identity-ledger-identities.js";
import { isCleanupUnresolved } from "./gates-normalise.js";
import { CICD_ESCALATION_STEP, CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import type { CicdConcernKind } from "./types/outcome.js";
import type {
  CicdEscalationDue,
  CicdIncidentDisposition,
  CoalescedCicdConcern,
  DevPipelineOutcome,
  OpenDevCicdConcern,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

const IGNORED_STEPS = new Set([
  "architect",
  "subarchitect",
  "pm",
  "pm-validate",
  "steer-reconcile",
  "intent",
  "plan-check",
  "plan-review",
  "pack-prep",
  "packprep",
  "setup",
  "merge-checks",
  "debt",
  DEV_PIPELINE_STEP,
  CICD_ESCALATION_STEP,
]);

type RaisedConcern = Pick<OpenDevCicdConcern, "kind" | "summary" | "evidence">;

/**
 * The incident identity: the shared recorded-concern identity over kind and
 * normalized summary. Evidence never forms it; it scopes the incident.
 */
export function cicdIncidentIdentity(concern: RaisedConcern): string {
  return recordedConcernId({ kind: concern.kind, text: concern.summary });
}

function concernEvidenceKey(value: string | undefined): string {
  return normalizeConcernText(value ?? "");
}

function sourceLabel(rec: StepRecord): string {
  return `${rec.slug ?? rec.architect ?? "goal"} ${rec.step} r${rec.round}`;
}

function raisedConcern(
  rec: StepRecord,
  tasksBySlug: ReadonlyMap<string, TaskFile>,
): RaisedConcern | undefined {
  const raised = rec.outcome?.cicdConcern;
  if (
    !raised ||
    rec.actor !== "agent" ||
    !rec.slug ||
    IGNORED_STEPS.has(rec.step)
  ) {
    return undefined;
  }
  const task = tasksBySlug.get(rec.slug);
  if (!task || task.kind !== "development") return undefined;
  return raised;
}

interface Incident {
  identity: string;
  evidenceKey: string;
  /** Every raise merged into this incident, by record seq. */
  raises: number[];
  concernSeq: number;
  slug: string;
  step: string;
  kind: CicdConcernKind;
  summary: string;
  evidence?: string;
  /** `slug step rN` of the record that first raised the incident. */
  source: string;
  state: "pending" | "owned" | "addressed";
  pipelineSeq?: number;
  pipelineOutcome?: DevPipelineOutcome;
  pipelineSummary?: string;
  pipelineWorktree?: string;
  couldNotStart?: true;
  blocking?: boolean;
  /** Slug of the emergency repair task created for this incident, if any. */
  repairSlug?: string;
  /** The owned incident this pending raise repeats. */
  repeatOf?: CicdIncidentDisposition;
  /** What owns the incident once it leaves the pending queue. */
  disposition?: CicdIncidentDisposition;
}

function ownedDisposition(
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

function isGating(inc: Incident): boolean {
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

function dispositionLandedBefore(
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

function applyPipeline(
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

/**
 * A repair task landing closes the incidents it owned, so a later raise is a
 * recurrence rather than a repeat. A repeat raised while the repair was still
 * pending keeps its `repeatOf` until the next raise or coalescing record, which
 * `dispositionLandedBefore` closes; ownership is judged when the raise lands.
 */
function applyRepairLanding(incidents: Incident[], rec: StepRecord): void {
  if (
    rec.slug === undefined ||
    rec.ok !== true ||
    (rec.step !== "merge" && rec.step !== "finish")
  )
    return;
  for (const inc of incidents) {
    if (
      (inc.state === "owned" && inc.disposition?.slug === rec.slug) ||
      (inc.state === "pending" && inc.repairSlug === rec.slug)
    )
      inc.state = "addressed";
  }
}

function isSettledGreen(check: CheckResult): boolean {
  return check.ok && !check.skipped && !isCleanupUnresolved(check);
}

/**
 * A matching settled green ends the evidence lifetime of an incident that
 * already has a pipeline verdict. A pending incident without a verdict keeps
 * pipeline adjudication, and a record omitting the named gate never ends it
 * on an unrelated green.
 */
function applyMatchingGreen(
  incidents: Incident[],
  rec: StepRecord,
  gateCatalog?: DevCicdGateCatalog,
): void {
  if (!gateCatalog || !rec.checks || rec.checks.length === 0) return;
  for (const inc of incidents) {
    if (inc.state === "addressed") continue;
    if (inc.state === "pending" && inc.pipelineSeq === undefined) continue;
    const gateName = resolveDevCicdGateName(
      gateCatalog.gates,
      {
        summary: inc.summary,
        ...(inc.evidence ? { evidence: inc.evidence } : {}),
      },
      gateCatalog.fallbackGate,
    );
    if (
      rec.checks.some(
        (check) => check.name === gateName && isSettledGreen(check),
      )
    )
      inc.state = "addressed";
  }
}

function applyEscalation(incidents: Incident[], rec: StepRecord): void {
  const esc = rec.cicdEscalation;
  if (!esc) return;
  const inc = incidents.find(
    (candidate) =>
      (candidate.state === "pending" || candidate.state === "owned") &&
      (candidate.concernSeq === esc.concernSeq ||
        candidate.raises.includes(esc.concernSeq)),
  );
  if (!inc || inc.disposition?.kind === "escalation") return;
  inc.state = "owned";
  inc.disposition = ownedDisposition(inc, {
    kind: "escalation",
    seq: inc.pipelineSeq ?? rec.seq,
    resolvedSeq: rec.seq,
    outcome: inc.pipelineOutcome ?? "cannot close",
    ...(inc.couldNotStart ? { couldNotStart: true } : {}),
    worktree: inc.pipelineWorktree ?? "",
  });
}

function latestOwned(
  incidents: readonly Incident[],
  identity: string,
  key: string,
): Incident | undefined {
  for (let i = incidents.length - 1; i >= 0; i -= 1) {
    const inc = incidents[i]!;
    if (
      inc.state === "owned" &&
      inc.identity === identity &&
      inc.evidenceKey === key
    )
      return inc;
  }
  return undefined;
}

function findPending(
  incidents: readonly Incident[],
  identity: string,
  key: string,
): Incident | undefined {
  return incidents.find(
    (inc) =>
      inc.state === "pending" &&
      inc.identity === identity &&
      inc.evidenceKey === key,
  );
}

function applyRaise(
  incidents: Incident[],
  raised: RaisedConcern,
  rec: StepRecord,
  landedAt: ReadonlyMap<string, number>,
): void {
  const identity = cicdIncidentIdentity(raised);
  const key = concernEvidenceKey(raised.evidence);
  const pending = findPending(incidents, identity, key);
  if (pending) {
    if (!dispositionLandedBefore(pending.repeatOf, rec.seq, landedAt)) {
      pending.raises.push(rec.seq);
      return;
    }
    // The repair landed while this repeat was pending: a later raise is a
    // recurrence, not one more copy of the repeat.
    pending.state = "addressed";
  }
  const owned = latestOwned(incidents, identity, key);
  incidents.push({
    identity,
    evidenceKey: key,
    raises: [rec.seq],
    concernSeq: rec.seq,
    slug: rec.slug!,
    step: rec.step,
    kind: raised.kind,
    summary: raised.summary,
    ...(raised.evidence ? { evidence: raised.evidence } : {}),
    source: sourceLabel(rec),
    state: "pending",
    ...(raised.kind !== "failing" ? { blocking: false } : {}),
    ...(owned?.disposition ? { repeatOf: owned.disposition } : {}),
  });
}

function toConcern(inc: Incident): OpenDevCicdConcern {
  return {
    concernSeq: inc.concernSeq,
    slug: inc.slug,
    step: inc.step,
    kind: inc.kind,
    summary: inc.summary,
    ...(inc.evidence ? { evidence: inc.evidence } : {}),
    ...(inc.pipelineSeq !== undefined
      ? {
          pipelineSeq: inc.pipelineSeq,
          ...(inc.pipelineOutcome
            ? {
                pipelineOutcome: inc.pipelineOutcome,
                pipelineSummary: inc.pipelineSummary,
              }
            : {}),
        }
      : {}),
    ...(inc.repairSlug ? { repairSlug: inc.repairSlug } : {}),
    ...(inc.blocking === false ? { blocking: false } : {}),
    ...(inc.repeatOf ? { repeatOf: inc.repeatOf } : {}),
  };
}

interface TaskSequenceMaps {
  firstSeqBySlug: ReadonlyMap<string, number>;
  terminalSeqBySlug: ReadonlyMap<string, number>;
  inferredStatus: ReadonlyMap<string, TaskStatus>;
}

function terminalStatusForRecord(rec: StepRecord): TaskStatus | undefined {
  if (rec.ok === true && rec.step === "merge") return "merged" as TaskStatus;
  if (rec.ok === true && rec.step === "finish") return "finished" as TaskStatus;
  if (rec.ok === true && rec.step === "park") return "parked" as TaskStatus;
  if (rec.step === "cancel") return "cancelled" as TaskStatus;
  if ((rec.outcome as { status?: string } | undefined)?.status === "parked")
    return "parked" as TaskStatus;
  return undefined;
}

function collectTaskSequenceMaps(
  records: readonly StepRecord[],
): TaskSequenceMaps {
  const firstSeqBySlug = new Map<string, number>();
  const terminalSeqBySlug = new Map<string, number>();
  const inferredStatus = new Map<string, TaskStatus>();
  for (const rec of records) {
    if (rec.endedAt === undefined) continue;
    if (rec.slug === undefined) continue;
    const slug = rec.slug;
    const firstSeq = firstSeqBySlug.get(slug);
    if (firstSeq === undefined || rec.seq < firstSeq)
      firstSeqBySlug.set(slug, rec.seq);
    const terminalStatus = terminalStatusForRecord(rec);
    if (terminalStatus !== undefined) {
      if (!terminalSeqBySlug.has(slug)) terminalSeqBySlug.set(slug, rec.seq);
      inferredStatus.set(slug, terminalStatus);
    }
  }
  return { firstSeqBySlug, terminalSeqBySlug, inferredStatus };
}

function applyDerivationRecord(
  incidents: Incident[],
  coalesced: CoalescedCicdConcern[],
  rec: StepRecord,
  tasks: readonly TaskFile[],
  tasksBySlug: ReadonlyMap<string, TaskFile>,
  landedAt: ReadonlyMap<string, number>,
  sequences: TaskSequenceMaps,
  gateCatalog?: DevCicdGateCatalog,
): void {
  if (rec.endedAt === undefined) return;
  const raised = raisedConcern(rec, tasksBySlug);
  if (raised) {
    applyRaise(incidents, raised, rec, landedAt);
    return;
  }
  if (rec.step === DEV_PIPELINE_STEP)
    applyPipeline(
      incidents,
      coalesced,
      rec,
      tasks,
      landedAt,
      sequences.firstSeqBySlug,
      sequences.terminalSeqBySlug,
    );
  else {
    applyRepairLanding(incidents, rec);
    applyMatchingGreen(incidents, rec, gateCatalog);
    applyEscalation(incidents, rec);
  }
}

function escalationRepairSlug(inc: Incident): string | undefined {
  if (inc.state === "pending" && inc.pipelineOutcome === "cannot close")
    return inc.repairSlug;
  if (inc.state === "owned" && inc.disposition?.kind === "task")
    return inc.disposition.slug;
  return undefined;
}

function escalationDueForIncident(
  inc: Incident,
  taskStatuses: ReadonlyMap<string, TaskStatus> | undefined,
  inferredStatus: ReadonlyMap<string, TaskStatus>,
): CicdEscalationDue | undefined {
  if (inc.state === "addressed") return undefined;
  if (inc.disposition?.kind === "escalation") return undefined;
  const repairSlug = escalationRepairSlug(inc);
  if (repairSlug === undefined) return undefined;
  const status =
    taskStatuses?.get(repairSlug) ?? inferredStatus.get(repairSlug);
  if (status !== "finished" && status !== "parked" && status !== "cancelled")
    return undefined;
  return {
    concernSeq: inc.concernSeq,
    slug: inc.slug,
    kind: inc.kind,
    summary: inc.summary,
    ...(inc.evidence ? { evidence: inc.evidence } : {}),
    ...(inc.pipelineSummary ? { pipelineSummary: inc.pipelineSummary } : {}),
    repairSlug,
    repairStatus: status,
    gating: isGating(inc),
  };
}

function escalationsDueFor(
  incidents: readonly Incident[],
  taskStatuses: ReadonlyMap<string, TaskStatus> | undefined,
  inferredStatus: ReadonlyMap<string, TaskStatus>,
): CicdEscalationDue[] {
  const escalationsDue: CicdEscalationDue[] = [];
  for (const inc of incidents) {
    const due = escalationDueForIncident(inc, taskStatuses, inferredStatus);
    if (due) escalationsDue.push(due);
  }
  return escalationsDue;
}

/** The one derivation every CI/CD view reads. `records` arrive sorted by seq. */
export function deriveCicdIncidents(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  taskStatuses?: ReadonlyMap<string, TaskStatus>,
  gateCatalog?: DevCicdGateCatalog,
): {
  concern?: OpenDevCicdConcern;
  coalesced: CoalescedCicdConcern[];
  escalationsDue: CicdEscalationDue[];
} {
  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  const incidents: Incident[] = [];
  const coalesced: CoalescedCicdConcern[] = [];
  const { landedAt } = taskLandedMaps(records);
  const sequences = collectTaskSequenceMaps(records);
  for (const rec of records)
    applyDerivationRecord(
      incidents,
      coalesced,
      rec,
      tasks,
      tasksBySlug,
      landedAt,
      sequences,
      gateCatalog,
    );
  const escalationsDue = escalationsDueFor(
    incidents,
    taskStatuses,
    sequences.inferredStatus,
  );
  const active = incidents.find((inc) => inc.state === "pending");
  return {
    ...(active ? { concern: toConcern(active) } : {}),
    coalesced,
    escalationsDue,
  };
}
