/**
 * The record facts a turn target and its prompt read: the latest review,
 * acceptance, checks and merge-checks, the task's base commits, and the red
 * gate request count. Pure reads over the record list.
 */
import { recordedConcernId } from "../core/concerns.js";
import type { ConcernDisposition } from "./concern-disposition-types.js";
import {
  concernIdentitiesForRecord,
  deriveConcerns,
  isConcernDismissed,
} from "./concern-dispositions.js";
import { DECIDE_STEP } from "./pending-signal.js";
import { qaReportOf } from "./qa.js";
import {
  bySeq,
  formatFixDispositions,
  formatReviewFindings,
} from "./record.js";
import {
  agentSteps,
  isValidateAdjudicator,
  isVerdictStep,
  validateRunBefore,
} from "./review.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";

/** The step's ended agent sessions for this task, oldest first. */
export function resumePriors(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
): StepRecord[] {
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        r.endedAt &&
        r.session &&
        r.step === stepId,
    )
    .sort(bySeq);
}
export function lastReview(
  records: StepRecord[],
  slug: string,
  flow: FlowDefinition,
): StepRecord | undefined {
  const reviewIds = new Set(
    flow.steps.filter((s) => s.review || s.adjudicate).map((s) => s.id),
  );
  return records
    .filter((r) => r.slug === slug && reviewIds.has(r.step) && r.outcome)
    .sort(bySeq)
    .at(-1);
}

/**
 * The latest turn that accepted or sent back the work: a review, QA or review
 * adjudicator. The author sees its findings; QA sees the findings its next
 * round answers even when the checks record between them is newer.
 */
export function lastAcceptance(
  records: StepRecord[],
  slug: string,
  flow: FlowDefinition,
): StepRecord | undefined {
  const verdictIds = new Set(flow.steps.filter(isVerdictStep).map((s) => s.id));
  return records
    .filter((r) => r.slug === slug && verdictIds.has(r.step) && r.outcome)
    .sort(bySeq)
    .at(-1);
}

/** The latest productive agent turn: the fix whose dispositions a deferred review judges. */
function lastProductiveTurn(
  records: StepRecord[],
  slug: string,
  flow: FlowDefinition,
): StepRecord | undefined {
  const productiveIds = new Set(
    flow.steps.filter((s) => !isVerdictStep(s)).map((s) => s.id),
  );
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        r.outcome &&
        productiveIds.has(r.step),
    )
    .sort(bySeq)
    .at(-1);
}

/**
 * The first routed productive agent turn answering `acceptance`, selected
 * as `replyAnswer` selects it for review agreements: same slug and
 * revision, after the acceptance, in round `acceptance.round + 1`, and
 * before the next verdict step record for the task. Productive means a
 * non-verdict step, as in `lastProductiveTurn`; a same-round gate-fix turn
 * after the reply turn must not supersede the turn the next review judges.
 */
function answeringTurn(
  records: StepRecord[],
  slug: string,
  flow: FlowDefinition,
  acceptance: StepRecord | undefined,
): StepRecord | undefined {
  if (!acceptance) return undefined;
  const productiveIds = new Set(
    flow.steps.filter((s) => !isVerdictStep(s)).map((s) => s.id),
  );
  const verdictIds = new Set(
    flow.steps.filter((s) => isVerdictStep(s)).map((s) => s.id),
  );
  const nextVerdictSeq = records
    .filter(
      (r) =>
        r.slug === slug && verdictIds.has(r.step) && r.seq > acceptance.seq,
    )
    .sort(bySeq)[0]?.seq;
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        r.outcome &&
        r.endedAt !== undefined &&
        r.stop?.kind !== "truncated" &&
        r.outcome?.verdict === undefined &&
        qaReportOf(r.outcome) === undefined &&
        r.round === acceptance.round + 1 &&
        productiveIds.has(r.step) &&
        (r.revision ?? 0) === (acceptance.revision ?? 0) &&
        r.seq > acceptance.seq &&
        (nextVerdictSeq === undefined || r.seq < nextVerdictSeq),
    )
    .sort(bySeq)
    .at(0);
}

/**
 * The current fix round's per-finding dispositions for the deferred review:
 * every reply by its finding number, plus the fix summary. When a prior
 * review (or, for a QA step, the latest acceptance) has a turn answering it,
 * that turn's dispositions are annotated with the prior outcome. Otherwise
 * round 1 has no fix to judge unless a cleanliness revision turn ran, and a
 * stale turn must never speak for this one.
 */
export function fixDispositions(
  records: StepRecord[],
  slug: string,
  flow: FlowDefinition,
  round: number,
  state?: TaskState,
  qaStep = false,
): string {
  const prior = qaStep
    ? lastAcceptance(records, slug, flow)
    : lastReview(records, slug, flow);
  if (prior?.outcome) {
    const answer = answeringTurn(records, slug, flow, prior);
    if (answer?.outcome) {
      return formatFixDispositions(answer.outcome, prior.outcome);
    }
  }
  if (round < 2 && !state?.cleanlinessJustified) return "";
  const fix = lastProductiveTurn(records, slug, flow);
  if (!fix || fix.round !== round || !fix.outcome) return "";
  return formatFixDispositions(fix.outcome);
}

/**
 * Whether a realized disposition still leaves this concern to this task:
 * addressed/dismissed concerns and ones handed off to another task or the
 * architect do not; a concern this task owns or fixes stays available. With
 * no disposition, the concern is still open.
 */
function dispositionKeepsAuthorConcern(
  disposition: ConcernDisposition | undefined,
  slug: string,
): boolean {
  if (disposition === undefined) return true;
  if (
    disposition.kind === "addressed" ||
    disposition.kind === "dismissed" ||
    disposition.kind === "plan-checker" ||
    disposition.kind === "architect"
  )
    return false;
  return disposition.slug === slug;
}

/**
 * Non-dismissed concerns raised by the task's author (implementer) and QA
 * turns that still belong to this task, deduplicated by concern fingerprint so
 * each reaches the reviewer. Realized dispositions drop addressed, dismissed
 * and handed-off concerns; task facts retain a concern this task owns and drop
 * one owned elsewhere.
 */
export function authorConcerns(
  records: readonly StepRecord[],
  slug: string,
  flow: FlowDefinition,
  taskFacts?: TaskFile | readonly TaskFile[],
): string {
  const authorStepIds = new Set(
    flow.steps
      .filter(
        (s) => !s.review && s.adjudicate === undefined && s.id !== "resolve",
      )
      .map((s) => s.id),
  );
  const authorRecords = records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        r.outcome &&
        authorStepIds.has(r.step),
    )
    .sort(bySeq);
  const given: readonly TaskFile[] =
    taskFacts === undefined
      ? []
      : Array.isArray(taskFacts)
        ? (taskFacts as readonly TaskFile[])
        : [taskFacts as TaskFile];
  const tasks = [...given].sort(
    (a, b) => Number(b.slug === slug) - Number(a.slug === slug),
  );
  const dispositions = deriveConcerns(records, { tasks }).dispositions;
  const byId = new Map<string, string>();
  for (const rec of authorRecords) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (isConcernDismissed(dispositions, rec, concern)) continue;
      const identities = concernIdentitiesForRecord(rec, concern);
      if (
        identities.length > 0 &&
        !identities.some((id) =>
          dispositionKeepsAuthorConcern(dispositions.get(id), slug),
        )
      )
        continue;
      byId.set(
        recordedConcernId(concern),
        `- [${concern.kind}/${concern.calibration}] ${concern.text}${
          concern.evidence ? ` (${concern.evidence})` : ""
        } — ${rec.step} r${rec.round}`,
      );
    }
  }
  return [...byId.values()].join("\n");
}

/** The latest decide turn's outcome, the findings a `changes` decision hands on. */
export function lastDecide(
  records: StepRecord[],
  slug: string,
): StepRecord | undefined {
  return records
    .filter((r) => r.slug === slug && r.step === DECIDE_STEP && r.outcome)
    .sort(bySeq)
    .at(-1);
}

export function lastChecks(
  records: StepRecord[],
  slug: string,
): StepRecord | undefined {
  return records
    .filter((r) => r.slug === slug && r.step === "checks")
    .sort(bySeq)
    .at(-1);
}

export function lastMergeChecks(
  records: StepRecord[],
  slug: string,
): StepRecord | undefined {
  return records
    .filter((r) => r.slug === slug && r.step === "merge-checks")
    .sort(bySeq)
    .at(-1);
}

export function firstBase(
  records: StepRecord[],
  slug: string,
): string | undefined {
  return records
    .filter((r) => r.slug === slug && r.actor === "agent" && r.base)
    .sort(bySeq)[0]?.base;
}

/**
 * The commit the task's current revision started from: the first agent record
 * stamped with that revision. Records without the field read as revision 0,
 * as derive treats them. An amend's first turn stamps the integration head it
 * merged, which is the range a review of the revised branch should judge.
 */
export function revisionBase(
  records: StepRecord[],
  slug: string,
  revision: number,
): string | undefined {
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        (r.revision ?? 0) === revision &&
        r.base,
    )
    .sort(bySeq)[0]?.base;
}

export function countRedGateRequests(
  records: readonly StepRecord[],
  slug: string,
): number {
  let count = 0;
  for (const rec of records) {
    if (rec.slug !== slug || !rec.endedAt) continue;
    if (rec.step === "checks" && rec.ok === false) count += 1;
    else if (
      rec.step === "merge" &&
      rec.ok === false &&
      rec.cause?.kind === "gates"
    )
      count += 1;
  }
  return count;
}

/**
 * Validate-review outcomes for the adjudicator: every review of its run in
 * the current round, newest record per step, in flow order. Empty when the
 * step is not a validate adjudicator or no review ran yet.
 */
export function validateReviewOutcomes(
  records: readonly StepRecord[],
  slug: string,
  flow: FlowDefinition,
  adjudicatorId: string,
  round: number,
): string {
  const steps = agentSteps(flow);
  const idx = steps.findIndex((s) => s.id === adjudicatorId);
  if (idx < 0 || !isValidateAdjudicator(steps[idx])) return "";
  const run = validateRunBefore(steps, idx);
  const sections: string[] = [];
  for (const i of run) {
    const step = steps[i]!;
    const rec = records
      .filter(
        (r) =>
          r.slug === slug &&
          r.step === step.id &&
          r.round === round &&
          r.outcome,
      )
      .sort(bySeq)
      .at(-1);
    if (!rec?.outcome) continue;
    const body = formatReviewFindings(rec.outcome);
    sections.push(
      `## ${step.id} (${rec.outcome.verdict ?? "no verdict"})\n${body}`,
    );
  }
  return sections.join("\n\n");
}
