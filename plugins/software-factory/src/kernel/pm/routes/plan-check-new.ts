import type {
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  TaskFile,
} from "../../types.js";

/** The slugs of a plan-check's `new` follow-ups: fresh tasks, not parked work. */
export function newFollowUpSlugs(
  followUps: readonly PlanCheckFollowUp[],
): Set<string> {
  return new Set(
    followUps.filter((item) => item.kind === "new").map((item) => item.slug),
  );
}

/**
 * A `new` follow-up continues as exactly the task it names: that slug, under
 * the follow-up's milestone, with no `base:` (it continues no park). A leave
 * writes nothing.
 */
export function newFollowUpWriteFindings(
  followUps: readonly PlanCheckFollowUp[],
  actionOf: ReadonlyMap<string, PlanCheckRouteEntry["action"]>,
  created: ReadonlyMap<string, TaskFile>,
): string[] {
  const findings: string[] = [];
  for (const item of followUps) {
    if (item.kind !== "new") continue;
    const made = created.get(item.slug);
    if (actionOf.get(item.slug) !== "continue") {
      if (made) {
        findings.push(
          `new follow-up "${item.slug}" was left for the architect but gained a task file; leave writes no task`,
        );
      }
      continue;
    }
    if (!made) {
      findings.push(
        `new follow-up "${item.slug}" is continued but no task file "${item.slug}" was written`,
      );
    } else if (made.base !== undefined) {
      findings.push(
        `new task "${item.slug}" names base "${made.base}"; a new follow-up continues no park`,
      );
    } else if (made.milestone !== item.milestone) {
      findings.push(
        `new task "${item.slug}" milestone is ${made.milestone === undefined ? "absent" : `"${made.milestone}"`}; the follow-up names "${item.milestone}"`,
      );
    }
  }
  return findings;
}
