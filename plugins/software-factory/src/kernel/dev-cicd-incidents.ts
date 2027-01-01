/**
 * Dev-raised CI/CD incidents: one pending queue over the raise, pipeline and
 * cicd-escalation records. Identity is the shared concern identity (kind + normalized
 * summary) plus the evidence key, so an exact repeat of an owned incident is
 * one incident while new evidence and distinct reports stay separate. A
 * repeat of an owned incident is a pending raise carrying that disposition;
 * the pipeline admission coalesces it without running. A `cannot close`
 * verdict stays pending on its emergency repair task until it lands or a
 * cicd-escalation record owns the incident. A matching settled green on any
 * record ends the incident's evidence lifetime after its verdict, so a fresh
 * failure reopens instead of merging into a stale advisory/owned scope;
 * pending incidents without a verdict keep pipeline adjudication.
 */

import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import { buildConcernAliases, taskLandedMaps } from "./concern-identities.js";
import { stripTimestamps } from "./gate-identity-ledger-identities.js";
import {
  DEV_PIPELINE_STEP,
  type DevCicdGateCatalog,
} from "./dev-cicd-types.js";
import { CICD_ESCALATION_STEP } from "./cicd-repair-types.js";
import type {
  CicdEscalationDue,
  CoalescedCicdConcern,
  OpenDevCicdConcern,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";
import type { Incident, RaisedConcern } from "./dev-cicd-incidents-types.js";
import {
  applyPipeline,
  dispositionLandedBefore,
  isGating,
  ownedDisposition,
} from "./dev-cicd-incidents-pipeline.js";
import {
  applyMatchingGreen,
  escalationConcernIds,
  escalationSeqOf,
  taskLinksConcernIds,
} from "./dev-cicd-incidents-lifetime.js";

const IGNORED_STEPS = new Set([
  "architect",
  "subarchitect",
  "pm",
  "pm-validate",
  "pm-item-decision",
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

/**
 * The incident identity: the shared recorded-concern identity over kind and
 * normalized summary. Evidence never forms it; it scopes the incident.
 */
export function cicdIncidentIdentity(concern: RaisedConcern): string {
  return recordedConcernId({ kind: concern.kind, text: concern.summary });
}

function concernEvidenceKey(value: string | undefined): string {
  return normalizeConcernText(stripTimestamps(value ?? ""));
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

/**
 * A repair task landing closes the incidents it owned, so a later raise is a
 * recurrence rather than a repeat. A repeat raised while the repair was still
 * pending keeps its `repeatOf` until the next raise or coalescing record, which
 * `dispositionLandedBefore` closes; ownership is judged when the raise lands.
 * An escalated incident also closes when a task citing the escalation record's
 * concern lands after it.
 */
function applyRepairLanding(
  incidents: Incident[],
  rec: StepRecord,
  tasksBySlug: ReadonlyMap<string, TaskFile>,
  aliases: ReadonlyMap<string, readonly string[]>,
  escalationIds: ReadonlyMap<number, readonly string[]>,
): void {
  if (
    rec.slug === undefined ||
    rec.ok !== true ||
    (rec.step !== "merge" && rec.step !== "finish")
  )
    return;
  const task = tasksBySlug.get(rec.slug);
  for (const inc of incidents) {
    const escalationSeq = escalationSeqOf(inc);
    const linkedEscalation =
      escalationSeq !== undefined &&
      escalationSeq < rec.seq &&
      inc.state !== "addressed" &&
      taskLinksConcernIds(
        task,
        aliases,
        escalationIds.get(escalationSeq) ?? [],
      );
    if (
      (inc.state === "owned" && inc.disposition?.slug === rec.slug) ||
      (inc.state === "pending" && inc.repairSlug === rec.slug) ||
      linkedEscalation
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
      if (pending.repo === undefined && rec.repo !== undefined)
        pending.repo = rec.repo;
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
    ...(rec.repo ? { repo: rec.repo } : {}),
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
    ...(inc.repo ? { repo: inc.repo } : {}),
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
  aliases: ReadonlyMap<string, readonly string[]>,
  escalationIds: ReadonlyMap<number, readonly string[]>,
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
    applyRepairLanding(incidents, rec, tasksBySlug, aliases, escalationIds);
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
  const aliases = buildConcernAliases(records);
  const escalationIds = new Map<number, readonly string[]>();
  for (const rec of records) {
    if (rec.cicdEscalation === undefined) continue;
    const ids = escalationConcernIds(rec, aliases);
    if (ids.length > 0) escalationIds.set(rec.seq, ids);
  }
  for (const rec of records)
    applyDerivationRecord(
      incidents,
      coalesced,
      rec,
      tasks,
      tasksBySlug,
      landedAt,
      sequences,
      aliases,
      escalationIds,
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
