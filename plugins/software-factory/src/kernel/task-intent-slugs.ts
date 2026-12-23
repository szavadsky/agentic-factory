import type { StepEnv } from "./acceptance/types.js";
import { resolveGoalIntent } from "./intent-slugs.js";
import { isFrozenStatus } from "./pm/reconcile.js";
import type { KernelRuntime, TaskFile, TaskStatus } from "./types.js";

function isImmutableStatus(status: TaskStatus | undefined): boolean {
  return (
    status !== undefined && (isFrozenStatus(status) || status === "cancelled")
  );
}

/**
 * Findings for tasks whose `relatedIntentSlugs` name a slug the goal intent
 * does not annotate, or annotates `ctxOnly`. Parsing stays shape-only; the
 * membership check lives here so it rides the PM's invalid-outcome repair.
 * Terminal tasks (merged, finished, cancelled) are dropped before filtering:
 * reconcile restores their files byte for byte, so no actor can fix them.
 */
export async function relatedIntentFindings(
  runtime: StepEnv,
  tasks: readonly TaskFile[],
  status?: ReadonlyMap<string, TaskStatus>,
): Promise<string[]> {
  const active = status
    ? tasks.filter((task) => !isImmutableStatus(status.get(task.slug)))
    : tasks;
  const naming = active.filter((task) => task.relatedIntentSlugs.length > 0);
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
