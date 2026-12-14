/**
 * Dev-raised CI/CD incidents: one pending queue over the raise, pipeline and
 * architect records. Identity is the shared concern identity (kind + normalized
 * summary) plus the evidence key, so an exact repeat of an owned incident is
 * one incident while new evidence and distinct reports stay separate. A
 * repeat of an owned incident is a pending raise carrying that disposition;
 * the pipeline admission coalesces it without running.
 */

import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import { taskLandedMaps } from "./concern-identities.js";
import { DEV_PIPELINE_STEP } from "./dev-cicd-types.js";
import type { CicdConcernKind } from "./types/outcome.js";
import type {
  CicdIncidentDisposition,
  CoalescedCicdConcern,
  DevPipelineOutcome,
  OpenDevCicdConcern,
  StepRecord,
  TaskFile,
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
  needsArchitect: boolean;
  blocking?: boolean;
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

function dispositionLandedBefore(
  disposition: CicdIncidentDisposition | undefined,
  seq: number,
  landedAt: ReadonlyMap<string, number>,
): boolean {
  const slug = disposition?.slug;
  const landed = slug === undefined ? undefined : landedAt.get(slug);
  return landed !== undefined && landed < seq;
}

function applyPipeline(
  incidents: Incident[],
  coalesced: CoalescedCicdConcern[],
  rec: StepRecord,
  tasks: readonly TaskFile[],
  landedAt: ReadonlyMap<string, number>,
): void {
  const pipeline = rec.cicdPipeline;
  if (!pipeline) return;
  const inc = incidents.find(
    (candidate) =>
      candidate.state === "pending" &&
      candidate.raises.includes(pipeline.concernSeq),
  );
  if (!inc) return;
  if (pipeline.coalesced) {
    // A repeat raised while its repair was pending is moot once the landing
    // record precedes this coalescing record; it must not become owned again.
    inc.state = dispositionLandedBefore(pipeline.coalesced, rec.seq, landedAt)
      ? "addressed"
      : "owned";
    inc.disposition = pipeline.coalesced;
    coalesced.push({
      seq: rec.seq,
      concernSeq: inc.concernSeq,
      slug: inc.slug,
      step: inc.step,
      source: inc.source,
      kind: inc.kind,
      summary: inc.summary,
      ...(inc.evidence ? { evidence: inc.evidence } : {}),
      disposition: pipeline.coalesced,
    });
    return;
  }
  inc.pipelineSeq = rec.seq;
  inc.pipelineOutcome = pipeline.outcome;
  inc.pipelineSummary = pipeline.summary;
  inc.pipelineWorktree = pipeline.worktree;
  if (pipeline.couldNotStart === true) inc.couldNotStart = true;
  switch (pipeline.outcome) {
    case "architect design needed":
      inc.needsArchitect = true;
      if (pipeline.couldNotStart === true) inc.blocking = false;
      return;
    case "temporary workaround": {
      const repair = repairTask(tasks, inc.concernSeq);
      const landedSeq = repair ? landedAt.get(repair.slug) : undefined;
      if (landedSeq !== undefined && landedSeq < rec.seq) {
        inc.state = "addressed";
        return;
      }
      inc.state = "owned";
      inc.disposition = ownedDisposition(inc, {
        kind: repair ? "task" : "pipeline",
        seq: rec.seq,
        outcome: pipeline.outcome,
        worktree: pipeline.worktree,
        ...(repair ? { slug: repair.slug } : {}),
      });
      return;
    }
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
    if (inc.state === "owned" && inc.disposition?.slug === rec.slug)
      inc.state = "addressed";
  }
}

function applyArchitect(incidents: Incident[], rec: StepRecord): void {
  if (rec.actor !== "agent" || rec.step !== "architect") return;
  const outcome = rec.outcome;
  if (!outcome || outcome.status !== "done") return;
  if (outcome.decision !== "continue" && outcome.decision !== "done") return;
  if (outcome.resolveCicdConcern === false || outcome.cicdConcern) return;
  const inc = incidents.find(
    (candidate) =>
      candidate.state === "pending" &&
      candidate.needsArchitect &&
      candidate.pipelineSeq !== undefined &&
      rec.seq > candidate.pipelineSeq,
  );
  if (!inc || inc.pipelineSeq === undefined || !inc.pipelineOutcome) return;
  inc.state = "owned";
  inc.disposition = ownedDisposition(inc, {
    kind: "architect",
    seq: inc.pipelineSeq,
    resolvedSeq: rec.seq,
    outcome: inc.pipelineOutcome,
    ...(inc.couldNotStart ? { couldNotStart: true } : {}),
    worktree: inc.pipelineWorktree!,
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
    needsArchitect: false,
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
    needsArchitect: inc.needsArchitect,
    ...(inc.blocking === false ? { blocking: false } : {}),
    ...(inc.repeatOf ? { repeatOf: inc.repeatOf } : {}),
  };
}

/** The one derivation every CI/CD view reads. `records` arrive sorted by seq. */
export function deriveCicdIncidents(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): {
  concern?: OpenDevCicdConcern;
  coalesced: CoalescedCicdConcern[];
} {
  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  const incidents: Incident[] = [];
  const coalesced: CoalescedCicdConcern[] = [];
  const { landedAt } = taskLandedMaps(records);

  for (const rec of records) {
    if (rec.endedAt === undefined) continue;
    const raised = raisedConcern(rec, tasksBySlug);
    if (raised) {
      applyRaise(incidents, raised, rec, landedAt);
      continue;
    }
    if (rec.step === DEV_PIPELINE_STEP)
      applyPipeline(incidents, coalesced, rec, tasks, landedAt);
    else {
      applyRepairLanding(incidents, rec);
      applyArchitect(incidents, rec);
    }
  }

  const active = incidents.find((inc) => inc.state === "pending");
  return {
    ...(active ? { concern: toConcern(active) } : {}),
    coalesced,
  };
}
