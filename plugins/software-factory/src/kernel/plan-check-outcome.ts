/** Plan-check report validation over the active plans and brief concerns. */

import { isOutageStop } from "../harness/fallback.js";
import { infraCause, isCountedRecord, stopDetail } from "./cause.js";
import {
  citedConcernFindings,
  concernFindings,
} from "./plan-check-concerns.js";
import { newFollowUpFindings } from "./plan-check-new-findings.js";
import { planBullets } from "./plan-file.js";
import { PLAN_CHECK_ROUTES_STEP, PLAN_CHECK_STEP } from "./steps.js";
import { normalizeSlug, type Outcome, type StepRecord } from "./types.js";

/**
 * The slugs one plan names as task bullets. Prose mentions and nested bullets
 * (`  - done: …`) name no task, so a follow-up cannot hide behind them.
 */
export function planSlugs(plan: string): Set<string> {
  const slugs = new Set<string>();
  for (const raw of planBullets(plan).keys()) {
    const slug = normalizeSlug(raw);
    if (slug.length > 0) slugs.add(slug);
  }
  return slugs;
}

/**
 * Findings for a plan-check report whose follow-ups reach outside every active
 * plan: each follow-up's own slug must be a `- <slug> —` bullet in one of them.
 * A `missing-dep` follow-up's dead dependency may be absent from the plans; it
 * is the dep, not the slug acted on. Only a `done` outcome carries a report to
 * check. A concern entry must name a brief concern, and a `task` entry must
 * name one of the report's own follow-up slugs; a `new` follow-up's cited
 * concerns must name brief concerns too. When the caller has no record tree to
 * resolve ids against, the brief-id checks are skipped like the debt check is;
 * the follow-up and duplicate checks always run. `new` needs no bullet.
 */
export function validatePlanCheck(
  plans: readonly string[],
  outcome: Outcome,
  knownConcernIds?: ReadonlySet<string>,
  taken: ReadonlySet<string> = new Set(),
): string[] {
  if (outcome.status !== "done" || !outcome.planCheck) return [];
  const check = outcome.planCheck;
  const named = new Set(plans.flatMap((plan) => [...planSlugs(plan)]));
  const outside = [
    ...new Set(
      check.followUps
        .filter((followUp) => followUp.kind !== "new")
        .map((followUp) => normalizeSlug(followUp.slug))
        .filter((slug) => !named.has(slug)),
    ),
  ];
  const followUps = new Set(
    check.followUps.map((followUp) => normalizeSlug(followUp.slug)),
  );
  return [
    ...outside.map(
      (slug) =>
        `follow-up slug "${slug}" has no "- ${slug} —" bullet in the plan; merged and retired slugs are history`,
    ),
    ...newFollowUpFindings(check.followUps, plans, taken),
    ...concernFindings(check.concerns ?? [], followUps, knownConcernIds),
    ...citedConcernFindings(check.followUps, knownConcernIds),
  ];
}

/** True when a plan-check record delivered a valid report (not an outage or failed/empty turn). */
export function isCompletedPlanCheck(record: StepRecord): boolean {
  return (
    record.outcome?.status === "done" &&
    record.outcome.planCheck !== undefined &&
    !(record.stop?.kind === "infra" && isOutageStop(record.stop))
  );
}

/** Why a plan-check record ended without a usable report (`not run`), or undefined for silent/completed records. */
export function planCheckNotRunReason(record: StepRecord): string | undefined {
  const stop = record.stop;
  if (
    stop?.kind === "infra" &&
    (isOutageStop(stop) || !record.outcome?.planCheck)
  )
    return infraCause(stop);
  if (stop?.kind === "refusal") return stopDetail(stop);
  if (record.outcome?.status === "failed") {
    return record.outcome.summary || "plan checker returned no report";
  }
  if (record.outcome?.status === "blocked") {
    return record.outcome.summary || "plan checker blocked";
  }
  if (record.outcome?.status === "done" && !record.outcome.planCheck) {
    return record.outcome.summary || "plan checker returned no report";
  }
  return undefined;
}

/**
 * Closed plan-check turns that delivered a valid report since the last
 * consult in one architect's scope. Includes boundary, forced, item-reject,
 * and no-work checks so sticky routing and `architect` verdicts stay visible
 * even though those calls spend no round.
 */
export function completedPlanChecksSinceConsult(
  records: readonly StepRecord[],
  architect?: string,
): StepRecord[] {
  const lastArchitect = records
    .filter(
      (record) =>
        record.actor === "agent" &&
        isCountedRecord(record) &&
        (record.step === "architect" ||
          (architect !== undefined &&
            record.step === "subarchitect" &&
            record.architect === architect)),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return records
    .filter(
      (record) =>
        record.actor === "agent" &&
        record.step === PLAN_CHECK_STEP &&
        record.architect === architect &&
        isCountedRecord(record) &&
        isCompletedPlanCheck(record) &&
        (lastArchitect === undefined || record.seq > lastArchitect.seq),
    )
    .sort((a, b) => a.seq - b.seq);
}

/**
 * True when a completed natural wave-end check actually sent work back to
 * dispatch: its `plan-check-routes` record accepted at least one non-cancel
 * `continue` route before the next plan-check turn or consult.
 */
function sentWorkBackAtWaveEnd(
  records: readonly StepRecord[],
  check: StepRecord,
): boolean {
  if (check.planCheckOrigin !== "wave-end") return false;
  const planCheck = check.outcome?.planCheck;
  if (!planCheck || planCheck.verdict !== "progress") return false;
  if (planCheck.followUps.length === 0) return false;
  const nextBoundarySeq = records
    .filter(
      (record) =>
        record.seq > check.seq &&
        record.actor === "agent" &&
        (record.step === PLAN_CHECK_STEP ||
          record.step === "architect" ||
          record.step === "subarchitect"),
    )
    .reduce<number | undefined>(
      (min, record) =>
        min === undefined ? record.seq : Math.min(min, record.seq),
      undefined,
    );
  const kindOf = new Map(
    planCheck.followUps.map((followUp) => [followUp.slug, followUp.kind]),
  );
  return records.some(
    (record) =>
      record.step === PLAN_CHECK_ROUTES_STEP &&
      record.iteration === check.iteration &&
      record.seq > check.seq &&
      (nextBoundarySeq === undefined || record.seq < nextBoundarySeq) &&
      record.endedAt !== undefined &&
      record.ok === true &&
      (record.outcome?.planCheckRoutes ?? []).some(
        (entry) =>
          entry.action === "continue" && kindOf.get(entry.slug) !== "cancel",
      ),
  );
}

/**
 * Spent plan-check rounds since the last consult, one architect's scope only:
 * only a completed check at the natural end of an iteration (`wave-end`) that
 * actually sent work back counts as a round. Pre-consult boundary checks,
 * forced status checks, item-reject checks, no-work checks, and `not run`
 * records spend no round. The goal check (no architect) and an epic check
 * count against their own budget; an epic scope is reset by its own
 * subarchitect consult as well as by a top architect turn.
 */
export function planChecksSinceConsult(
  records: readonly StepRecord[],
  architect?: string,
): StepRecord[] {
  return completedPlanChecksSinceConsult(records, architect).filter((record) =>
    sentWorkBackAtWaveEnd(records, record),
  );
}

/**
 * Whether a boundary spends a checker round before the architect. The
 * checker runs before every consult with a plan, including when nothing is
 * open: its clean record is the architect's evidence that the plan still
 * holds. A waiting steer is no exception: the checker still runs before the
 * consult that answers it. The scope's own exhausted round bound and its
 * last completed `architect` verdict also skip the check: the consult is
 * their resolver.
 */
export function consultGate(input: {
  /** A plan exists to verify. */
  plan: boolean;
  records: StepRecord[];
  /** `limits.planCheckRounds`: wave-end rounds allowed before one consult. */
  bound: number;
  /** The scope whose budget this gate spends; absent is the goal check. */
  architect?: string;
}): "check" | "consult" {
  if (!input.plan) return "consult";
  const rounds = planChecksSinceConsult(input.records, input.architect);
  if (rounds.length >= input.bound) return "consult";
  const checks = completedPlanChecksSinceConsult(
    input.records,
    input.architect,
  );
  if (checks.at(-1)?.outcome?.planCheck?.verdict === "architect")
    return "consult";
  return "check";
}
