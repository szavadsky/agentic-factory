import { isOutageStop } from "../harness/fallback.js";
import { infraCause, stopDetail } from "./cause.js";
import type { PlanReviewPack } from "./context-pack.js";
import { PLAN_RETURN_STEP, PLAN_REVIEW_STEP } from "./plan-review.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import type {
  PlanReviewFinding,
  PlanReviewOutcome,
  StepRecord,
} from "./types.js";

/** Whether a return turn in this iteration answered one plan scope's review. */
function reviewAnswered(
  records: readonly StepRecord[],
  iteration: number,
  scope: string,
  lastReview: number,
): boolean {
  return records.some(
    (record) =>
      record.step === PLAN_RETURN_STEP &&
      record.actor === "agent" &&
      record.endedAt &&
      record.iteration === iteration &&
      (record.architect ?? MAIN_ARCHITECT) === scope &&
      record.seq > lastReview &&
      (record.outcome?.planReviewMarks?.length ?? 0) > 0,
  );
}

/** A custom flow step's delivery: notes or findings on a step the kernel does not own. */
function deliversStepFindings(record: StepRecord): boolean {
  return (
    record.step !== PLAN_REVIEW_STEP &&
    record.outcome?.status === "done" &&
    record.outcome.planReview !== undefined
  );
}

/** A custom step's findings tagged with the step; reviewer findings stay untagged. */
function tagSource(
  findings: PlanReviewOutcome,
  record: StepRecord,
): PlanReviewOutcome {
  if (record.step === PLAN_REVIEW_STEP) return findings;
  const tag = (list: PlanReviewFinding[]) =>
    list.map((finding) => ({ ...finding, source: record.step }));
  return {
    technical: tag(findings.technical),
    planNotes: tag(findings.planNotes),
  };
}

/** Why a plan-review record delivered no usable findings (`not run`), or undefined when it completed. */
function planReviewNotRunReason(record: StepRecord): string | undefined {
  const outcome = record.outcome;
  if (
    outcome?.status === "done" &&
    outcome.planReview !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  )
    return undefined;
  const stop = record.stop;
  if (stop?.kind === "infra") return infraCause(stop);
  if (stop?.kind === "refusal") return stopDetail(stop);
  if (outcome?.status === "failed" || outcome?.status === "blocked")
    return outcome.summary || "plan review returned no report";
  if (outcome?.status === "done")
    return outcome.summary || "plan review returned no report";
  return "plan review returned no report";
}

/**
 * The latest plan-review round the architect has not yet answered. A return
 * turn in the same iteration marks the findings, so they do not reappear in
 * the next pack; without one (policy `never`, or plan notes only) the next
 * architect marks them there. A newer failed attempt hides an older review:
 * the pack must not present stale findings about a plan the architect changed;
 * it shows the step as not run instead.
 */
export function latestPlanReview(
  records: StepRecord[],
): PlanReviewPack | undefined {
  const agentEnded = records.filter(
    (record) => record.actor === "agent" && record.endedAt,
  );
  const attempts = agentEnded.filter(
    (record) =>
      record.step === PLAN_REVIEW_STEP || deliversStepFindings(record),
  );
  if (attempts.length === 0) return undefined;
  // The newest round is the newest iteration that ran a review, whether or not
  // any reviewer delivered: a failed round must hide an older round's findings,
  // because the plan may have changed since.
  const iteration = Math.max(...attempts.map((record) => record.iteration));
  // Findings group by plan owner and reviewer alias: one alias reviews every
  // plan, so an alias-only map would keep the last plan's findings, while an
  // owner-only map would append a newer attempt to a stale one. A return
  // answers only its own plan, so an answered epic hides no other plan's
  // findings from the next pack.
  const byAttempt = new Map<
    string,
    { scope: string; alias: string; findings: PlanReviewOutcome }
  >();
  const notRun = new Map<string, string>();
  const lastReviewByScope = new Map<string, number>();
  for (const record of attempts
    .filter((entry) => entry.iteration === iteration)
    .sort((a, b) => a.seq - b.seq)) {
    const scope = record.architect ?? MAIN_ARCHITECT;
    const alias = record.alias ?? "plan-reviewer";
    const key = `${scope}\u0000${alias}\u0000${record.step}`;
    lastReviewByScope.set(scope, record.seq);
    const reason =
      record.step === PLAN_REVIEW_STEP
        ? planReviewNotRunReason(record)
        : undefined;
    if (reason !== undefined) {
      notRun.set(key, `planreview not run: ${reason} (${alias})`);
      byAttempt.delete(key);
      continue;
    }
    if (record.outcome?.status !== "done" || !record.outcome.planReview)
      continue;
    notRun.delete(key);
    byAttempt.set(key, {
      scope,
      alias,
      findings: tagSource(record.outcome.planReview, record),
    });
  }
  const unanswered = [...byAttempt.values()].filter(
    (attempt) =>
      !reviewAnswered(
        records,
        iteration,
        attempt.scope,
        lastReviewByScope.get(attempt.scope) ?? 0,
      ),
  );
  const notRunReasons = [...notRun.values()];
  if (unanswered.length === 0 && notRunReasons.length === 0) return undefined;
  const technical = unanswered.flatMap((entry) => entry.findings.technical);
  const planNotes = unanswered.flatMap((entry) => entry.findings.planNotes);
  if (technical.length + planNotes.length === 0 && notRunReasons.length === 0)
    return undefined;
  return {
    iteration,
    reviewers: [...new Set(unanswered.map((entry) => entry.alias))],
    technical,
    planNotes,
    ...(notRunReasons.length > 0 ? { notRun: notRunReasons } : {}),
  };
}
