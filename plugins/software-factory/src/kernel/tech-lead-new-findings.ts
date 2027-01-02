import { planMilestones } from "./plan-file.js";
import { normalizeSlug, type PlanCheckFollowUp } from "./types.js";

/** Findings for `new` follow-ups: a known milestone, a goal-unique slug, no other `milestone` or `concerns`. */
export function newFollowUpFindings(
  followUps: readonly PlanCheckFollowUp[],
  plans: readonly string[],
  taken: ReadonlySet<string>,
): string[] {
  const milestones = new Set(
    plans.flatMap((plan) => [...planMilestones(plan).keys()]),
  );
  const findings: string[] = [];
  for (const followUp of followUps) {
    const slug = normalizeSlug(followUp.slug);
    if (followUp.kind !== "new") {
      if (followUp.milestone !== undefined) {
        findings.push(
          `follow-up "${slug}" (${followUp.kind}) carries a milestone; only a new follow-up names one`,
        );
      }
      if (followUp.concerns !== undefined) {
        findings.push(
          `follow-up "${slug}" (${followUp.kind}) cites concerns; only a new follow-up cites concern keys`,
        );
      }
      continue;
    }
    if (followUp.milestone === undefined) {
      findings.push(
        `new follow-up "${slug}" names no milestone; name a milestone section of the plan`,
      );
    } else if (!milestones.has(followUp.milestone)) {
      findings.push(
        `new follow-up "${slug}" milestone "${followUp.milestone}" is no milestone section (\`## <slug> — <title>\`) in the plan`,
      );
    }
    if (taken.has(slug)) {
      findings.push(
        `new follow-up slug "${slug}" is already a task; a new follow-up needs a slug no task has used`,
      );
    }
  }
  return findings;
}
