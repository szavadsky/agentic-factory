/** Plan-check report validation over the active plans and brief concerns. */

import { isCountedRecord } from "./cause.js";
import {
  citedConcernFindings,
  concernFindings,
} from "./plan-check-concerns.js";
import { newFollowUpFindings } from "./plan-check-new-findings.js";
import {
  isCompletedPlanCheck,
  isFollowUpReviewCheck,
} from "./plan-check-predicates.js";
import { planBullets } from "./plan-file.js";
import { PLAN_CHECK_ROUTES_STEP, PLAN_CHECK_STEP } from "./steps.js";
import { normalizeSlug, type Outcome, type StepRecord } from "./types.js";

export {
  isCompletedPlanCheck,
  isFollowUpReviewCheck,
  planCheckNotRunReason,
} from "./plan-check-predicates.js";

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
 * the follow-up and duplicate checks always run. `new` needs no bullet. A
 * follow-up review reports no `followUps`; when `followUpReviewSlugs` is
 * defined, any follow-up slug it reports is rejected.
 */
const MISSING_FOLLOW_UP_REVIEW_PREFIX = 'follow-up review missing entry for "';

/** The reminder finding emitted when a checker report omits a waiting follow-up slug. */
export function missingFollowUpReviewFinding(slug: string): string {
  return `${MISSING_FOLLOW_UP_REVIEW_PREFIX}${slug}"; add a followUpReviews entry with action keep, shrink, or drop and a reason`;
}

/** Whether a validation finding is only an omitted `followUpReviews` entry. */
export function isMissingFollowUpReviewFinding(finding: string): boolean {
  return finding.startsWith(MISSING_FOLLOW_UP_REVIEW_PREFIX);
}

/**
 * Findings for `planCheck.followUpReviews`: each entry names one waiting
 * follow-up slug once, and every waiting slug receives a judgement (omitted
 * slugs trigger a reminder and count as `not run` if still absent after it).
 */
function followUpReviewFindings(
  entries: readonly { slug: string }[],
  expected?: ReadonlySet<string>,
): string[] {
  const findings: string[] = [];
  const seen = new Set<string>();
  const expectedNorm = expected
    ? new Set([...expected].map((slug) => normalizeSlug(slug)))
    : undefined;
  for (const entry of entries) {
    const slug = normalizeSlug(entry.slug);
    if (seen.has(slug)) {
      findings.push(
        `follow-up review "${slug}" is named twice; one entry per follow-up task`,
      );
      continue;
    }
    seen.add(slug);
    if (expectedNorm !== undefined && !expectedNorm.has(slug)) {
      findings.push(
        `follow-up review "${slug}" is not in the waiting follow-up list`,
      );
    }
  }
  if (expectedNorm !== undefined) {
    for (const slug of [...expectedNorm].sort()) {
      if (!seen.has(slug)) findings.push(missingFollowUpReviewFinding(slug));
    }
  }
  return findings;
}

export function validatePlanCheck(
  plans: readonly string[],
  outcome: Outcome,
  knownConcernIds?: ReadonlySet<string>,
  taken: ReadonlySet<string> = new Set(),
  followUpReviewSlugs?: ReadonlySet<string>,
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
    ...(followUpReviewSlugs === undefined
      ? []
      : [...followUps].map(
          (slug) =>
            `follow-up review reports follow-up "${slug}"; follow-up reviews report no followUps`,
        )),
    ...followUpReviewFindings(check.followUpReviews ?? [], followUpReviewSlugs),
  ];
}

/**
 * Closed plan-check turns that delivered a valid report since the last
 * consult in one architect's scope. Includes boundary, forced, item-reject,
 * and no-work checks so sticky routing and `architect` verdicts stay visible
 * even though those calls spend no round. Background `follow-up-review` turns
 * are excluded because they have no routing step and are not boundary checks.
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
        !isFollowUpReviewCheck(record) &&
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
