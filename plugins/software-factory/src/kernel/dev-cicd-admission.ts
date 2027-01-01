/**
 * Dev-pipeline admission: coalesce an exact repeat of an owned CI/CD incident
 * to its standing disposition before any pipeline work, and record a failed
 * run. The incident identity and disposition are derived in
 * `dev-cicd-incidents`; this module reads that decision and the goal's green,
 * repair-landing and gate-ledger evidence.
 */

import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { buildConcernAliases, taskLandedMaps } from "./concern-identities.js";
import { devCicdGateName } from "./dev-cicd-flaky.js";
import {
  escalationConcernIds,
  taskLinksConcernIds,
} from "./dev-cicd-incidents-lifetime.js";
import { customPipelineCandidates } from "./dev-cicd-ledger.js";
import type { DevPipelineRunResult } from "./dev-cicd-types.js";
import { readGateLedger } from "./gate-identity-ledger-store.js";
import { isCleanupUnresolved } from "./gate-predicates.js";
import type {
  CicdIncidentDisposition,
  KernelRuntime,
  OpenDevCicdConcern,
  StepRecord,
  TurnRecord,
} from "./types.js";

function coalescedSummary(repeat: CicdIncidentDisposition): string {
  const advisory = repeat.couldNotStart ? " (advisory)" : "";
  const resolved =
    repeat.resolvedSeq !== undefined
      ? repeat.kind === "escalation"
        ? `; escalated by cicd-escalation record #${repeat.resolvedSeq}`
        : `; resolved by record #${repeat.resolvedSeq}`
      : "";
  const repair = repeat.slug ? `; repair task ${repeat.slug}` : "";
  return `coalesced to record #${repeat.seq} (${repeat.outcome}${advisory}${resolved}${repair}): repeated raise of ${repeat.source}; no pipeline run`;
}

async function finishCoalesced(
  turn: TurnRecord,
  startedAt: number,
  concern: OpenDevCicdConcern,
  repeat: CicdIncidentDisposition,
): Promise<DevPipelineRunResult> {
  const record = await turn.finish({
    ok: true,
    wallMs: Math.max(0, Date.now() - startedAt),
    cicdPipeline: {
      concernSeq: concern.concernSeq,
      kind: concern.kind,
      outcome: repeat.outcome,
      summary: coalescedSummary(repeat),
      worktree: repeat.worktree,
      coalesced: repeat,
    },
  });
  return { record, ok: true, outcome: repeat.outcome };
}

function settledGreenOn(
  records: readonly StepRecord[],
  verdictSeq: number,
  gateName: string,
): boolean {
  return records.some(
    (rec) =>
      rec.endedAt !== undefined &&
      rec.seq > verdictSeq &&
      (rec.checks ?? []).some(
        (check) =>
          check.name === gateName &&
          check.ok &&
          !check.skipped &&
          !isCleanupUnresolved(check),
      ),
  );
}

async function escalationLinkedLanding(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  escalatedSeq: number,
): Promise<boolean> {
  const escalation = records.find(
    (rec) => rec.seq === escalatedSeq && rec.cicdEscalation !== undefined,
  );
  if (!escalation) return false;
  const aliases = buildConcernAliases(records);
  const ids = escalationConcernIds(escalation, aliases);
  if (ids.length === 0) return false;
  const tasks = await runtime.store.listTasks();
  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  return records.some(
    (rec) =>
      rec.seq > escalatedSeq &&
      rec.ok === true &&
      (rec.step === "merge" || rec.step === "finish") &&
      rec.slug !== undefined &&
      taskLinksConcernIds(tasksBySlug.get(rec.slug), aliases, ids),
  );
}

/**
 * Whether a landed repair, a matching settled green on any record, or the
 * gate ledger ended the incident after its verdict: a repeat is then a
 * recurrence and takes the normal route. No wall-clock expiry; materially
 * new evidence is scoped by the incident derivation, not here.
 */
async function repeatIncidentMoved(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  repeat: CicdIncidentDisposition,
): Promise<boolean> {
  const verdictSeq = repeat.seq;
  const gateName = devCicdGateName(runtime, concern);
  const records = await runtime.store.listRecords();
  if (repeat.slug !== undefined) {
    const { landedAt } = taskLandedMaps(records);
    const landedSeq = landedAt.get(repeat.slug);
    if (landedSeq !== undefined && landedSeq > verdictSeq) return true;
  }
  if (
    repeat.kind === "escalation" &&
    repeat.resolvedSeq !== undefined &&
    (await escalationLinkedLanding(runtime, records, repeat.resolvedSeq))
  )
    return true;
  if (settledGreenOn(records, verdictSeq, gateName)) return true;
  const ledger = await readGateLedger(runtime.store);
  return customPipelineCandidates(gateName, concern, repeat.worktree).some(
    (identity) =>
      ledger.entries.some(
        (entry) =>
          entry.gate === identity.gate &&
          (entry.repo ?? "") === (identity.repo ?? "") &&
          entry.fingerprint === identity.fingerprint &&
          entry.state === "resolved" &&
          (entry.resolvedSeq ?? -1) > verdictSeq,
      ),
  );
}

export async function finishFailedRun(
  turn: TurnRecord,
  startedAt: number,
  message: string,
): Promise<DevPipelineRunResult> {
  const record = await turn.finish({
    ok: false,
    wallMs: Math.max(0, Date.now() - startedAt),
    cause: makeCause("error", message),
  });
  return { record, ok: false, error: message };
}

/**
 * Returns a coalesced record for an exact repeat of an owned incident, or
 * `undefined` when this report is a first raise, a recurrence, or carries no
 * usable evidence (uncertain identity) and must run.
 */
export async function coalesceRepeat(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  turn: TurnRecord,
  startedAt: number,
): Promise<DevPipelineRunResult | undefined> {
  const repeat = concern.repeatOf;
  if (!repeat) return undefined;
  if (!concern.evidence?.trim()) return undefined;
  try {
    if (await repeatIncidentMoved(runtime, concern, repeat)) return undefined;
    return await finishCoalesced(turn, startedAt, concern, repeat);
  } catch (err) {
    return finishFailedRun(turn, startedAt, errorMessage(err));
  }
}
