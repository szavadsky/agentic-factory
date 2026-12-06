import { planMilestones } from "./plan-file.js";
import { designPlanFor } from "./task-design.js";
import type { KernelRuntime, TaskFile, TaskStatus } from "./types.js";

/**
 * Findings for tasks whose `milestone` names no milestone section in their own
 * plan (the epic's plan for an epic task, `plan.md` otherwise). Parsing stays
 * shape-only; the membership check lives here so it rides the PM repair turn.
 * Terminal tasks are dropped: their files are restored byte for byte, so no
 * actor can fix them and a collapsed milestone must not strand them.
 */
export async function milestoneFindings(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  status: ReadonlyMap<string, TaskStatus>,
): Promise<string[]> {
  const findings: string[] = [];
  const known = new Map<string, ReadonlySet<string>>();
  for (const task of tasks) {
    if (task.milestone === undefined) continue;
    const current = status.get(task.slug);
    if (
      current === "merged" ||
      current === "finished" ||
      current === "cancelled"
    ) {
      continue;
    }
    const plan = designPlanFor(runtime.store.goalDir, task);
    let slugs = known.get(plan.rel);
    if (slugs === undefined) {
      const text = await runtime.store.plans.read(plan.scope);
      slugs = new Set(planMilestones(text ?? "").keys());
      known.set(plan.rel, slugs);
    }
    if (!slugs.has(task.milestone)) {
      findings.push(
        `task "${task.slug}" milestone "${task.milestone}" is no milestone section (\`## <slug> — <title>\`) in ${plan.rel}`,
      );
    }
  }
  return findings;
}
