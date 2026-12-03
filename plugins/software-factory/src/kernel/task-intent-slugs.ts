import { resolveGoalIntent } from "./intent-slugs.js";
import type { KernelRuntime, TaskFile } from "./types.js";

/**
 * Findings for tasks whose `relatedIntentSlugs` name a slug the goal intent
 * does not annotate, or annotates `ctxOnly`. Parsing stays shape-only; the
 * membership check lives here so it rides the PM's invalid-outcome repair.
 */
export async function relatedIntentFindings(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
): Promise<string[]> {
  const naming = tasks.filter((task) => task.relatedIntentSlugs.length > 0);
  if (naming.length === 0) return [];
  const resolved = await resolveGoalIntent(runtime.store, {
    checkout: runtime.paths.goalCheckout,
  });
  if (resolved.kind === "missing-source") {
    return [
      `referenced intent file "${resolved.ref}" could not be resolved (${resolved.reason}); relatedIntentSlugs cannot be checked`,
    ];
  }
  const known = new Map(
    resolved.kind === "absent"
      ? []
      : resolved.slugs.map((item) => [item.slug, item.ctxOnly]),
  );
  const findings: string[] = [];
  for (const task of naming) {
    for (const slug of task.relatedIntentSlugs) {
      const ctxOnly = known.get(slug);
      if (ctxOnly === undefined) {
        findings.push(
          `task "${task.slug}" relatedIntentSlugs names "${slug}", which is not a [[Slug]] of the goal intent`,
        );
      } else if (ctxOnly) {
        findings.push(
          `task "${task.slug}" relatedIntentSlugs names "${slug}", which is ctxOnly context, not a deliverable`,
        );
      }
    }
  }
  return findings;
}
