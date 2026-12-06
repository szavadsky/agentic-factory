import { planMilestones } from "./plan-file.js";
import type { PlanMilestone } from "./plan-file-types.js";
import { designPlanFor } from "./task-design.js";
import type { KernelRuntime, TaskFile, TaskStatus } from "./types.js";

/** Whether `later` runs after `earlier`, through any chain of `after:` lines. */
function runsAfter(
  milestones: ReadonlyMap<string, PlanMilestone>,
  later: string,
  earlier: string,
): boolean {
  const seen = new Set<string>();
  const pending = [later];
  while (pending.length > 0) {
    const slug = pending.pop()!;
    if (seen.has(slug)) continue;
    seen.add(slug);
    for (const before of milestones.get(slug)?.after ?? []) {
      if (before === earlier) return true;
      pending.push(before);
    }
  }
  return false;
}

/**
 * Findings for tasks whose `milestone` names no milestone section in their own
 * plan (the epic's plan for an epic task, `plan.md` otherwise), and for a task
 * dep that points against the plan's `after:` order: a task depending on a task
 * of a milestone ordered after its own. Parsing stays shape-only; the checks
 * live here so they ride the PM repair turn. The kernel never derives deps
 * from the order; the PM writes the exact DAG.
 * Terminal tasks are dropped: their files are restored byte for byte, so no
 * actor can fix them and a collapsed milestone must not strand them.
 */
export async function milestoneFindings(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  status: ReadonlyMap<string, TaskStatus>,
): Promise<string[]> {
  const findings: string[] = [];
  const known = new Map<string, ReadonlyMap<string, PlanMilestone>>();
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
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
    let milestones = known.get(plan.rel);
    if (milestones === undefined) {
      const text = await runtime.store.plans.read(plan.scope);
      milestones = planMilestones(text ?? "");
      known.set(plan.rel, milestones);
    }
    if (!milestones.has(task.milestone)) {
      findings.push(
        `task "${task.slug}" milestone "${task.milestone}" is no milestone section (\`## <slug> — <title>\`) in ${plan.rel}`,
      );
      continue;
    }
    for (const dep of task.deps) {
      const depTask = bySlug.get(dep);
      const depMilestone = depTask?.milestone;
      // Milestone slugs are plan-local: another plan's dep has no place in this order.
      if (
        depTask !== undefined &&
        depTask.epic === task.epic &&
        depMilestone !== undefined &&
        depMilestone !== task.milestone &&
        runsAfter(milestones, depMilestone, task.milestone)
      ) {
        findings.push(
          `task "${task.slug}" (milestone "${task.milestone}") depends on "${dep}" of milestone "${depMilestone}", which ${plan.rel} orders after "${task.milestone}" (\`after:\`); reverse the dep or drop it`,
        );
      }
    }
  }
  return findings;
}

/**
 * The task's milestone `limits:` lines from its plan (goal or epic), formatted
 * for turn prompts; empty when the task has no milestone, the plan is absent,
 * or the milestone declares no limits.
 */
export async function milestoneLimitsText(
  runtime: KernelRuntime,
  task: Pick<TaskFile, "epic" | "milestone">,
): Promise<string> {
  if (task.milestone === undefined) return "";
  const plan = designPlanFor(runtime.store.goalDir, task);
  const text = await runtime.store.plans.read(plan.scope);
  if (text === null) return "";
  const limits = planMilestones(text).get(task.milestone)?.limits;
  return limits && limits.length > 0 ? limits.join("\n  ") : "";
}
