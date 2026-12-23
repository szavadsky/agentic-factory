/** Plan-check report validation over the active plans and brief concerns. */

import {
  citedConcernFindings,
  concernFindings,
} from "./plan-check-concerns.js";
import { newFollowUpFindings } from "./plan-check-new-findings.js";
import { planBullets } from "./plan-file.js";
import { normalizeSlug, type Outcome } from "./types.js";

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
