/**
 * Dev-pipeline admission: coalesce an exact repeat of an owned CI/CD incident
 * to its standing disposition before any pipeline work, and record a failed
 * run. The incident identity and disposition are derived in
 * `dev-cicd-incidents`; this module reads that decision and the goal's green
 * and gate-ledger evidence.
 */

import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { devCicdGateName } from "./dev-cicd-flaky.js";
import { customPipelineCandidates } from "./dev-cicd-ledger.js";
import type { DevPipelineRunResult } from "./dev-cicd-types.js";
import { readGateLedger } from "./gate-identity-ledger-store.js";
import { isCleanupUnresolved } from "./gate-evidence.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  CicdIncidentDisposition,
  KernelRuntime,
  OpenDevCicdConcern,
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

/**
 * Whether a green run or the gate ledger ended the incident after its verdict:
 * a repeat is then a recurrence and takes the normal route.
 */
async function repeatIncidentMoved(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  repeat: CicdIncidentDisposition,
): Promise<boolean> {
  const verdictSeq = repeat.seq;
  const gateName = devCicdGateName(runtime, concern);
  const records = await runtime.store.listRecords();
  const green = records.some(
    (rec) =>
      rec.endedAt !== undefined &&
      rec.seq > verdictSeq &&
      rec.step === TESTER_STEP &&
      (rec.checks ?? []).some(
        (check) =>
          check.name === gateName &&
          check.ok &&
          !check.skipped &&
          !isCleanupUnresolved(check),
      ),
  );
  if (green) return true;
  const ledger = await readGateLedger(runtime.store);
  return customPipelineCandidates(gateName, concern, repeat.worktree).some(
    (identity) =>
      ledger.entries.some(
        (entry) =>
          entry.gate === identity.gate &&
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
 * `undefined` when this report is a first raise or a recurrence and must run.
 */
export async function coalesceRepeat(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  turn: TurnRecord,
  startedAt: number,
): Promise<DevPipelineRunResult | undefined> {
  const repeat = concern.repeatOf;
  if (!repeat) return undefined;
  try {
    if (await repeatIncidentMoved(runtime, concern, repeat)) return undefined;
    return await finishCoalesced(turn, startedAt, concern, repeat);
  } catch (err) {
    return finishFailedRun(turn, startedAt, errorMessage(err));
  }
}
