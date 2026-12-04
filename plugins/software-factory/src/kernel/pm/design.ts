/** The PM turn's design selectors: carry selected plan text into derived tasks. */

import {
  carryDesign,
  designPlanFor,
  replaceTaskBody,
  resolveDesign,
} from "../task-design.js";
import { parseTaskFile } from "../tasks.js";
import type { KernelRuntime, State, TaskFile } from "../types.js";

/**
 * The design selectors of every live task: a selector that resolves to nothing
 * is a finding the PM repair turn fixes. A task this turn wrote or created
 * gets the selected plan text written into its body under the fixed heading;
 * untouched tasks are only validated, never rewritten.
 */
export async function designTaskFiles(
  runtime: KernelRuntime,
  state: State,
  taskSnapshot: Map<string, string>,
): Promise<string[]> {
  const texts = await runtime.store.tasks.texts();
  const plans = new Map<string, string | null>();
  const findings: string[] = [];
  for (const [slug, text] of [...texts.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let task: TaskFile;
    try {
      task = parseTaskFile(text, slug, runtime.configs.process.taskTypes);
    } catch {
      continue;
    }
    if (!task.design?.length) continue;
    const status = state.tasks[slug]?.status;
    if (status === "merged" || status === "finished" || status === "cancelled")
      continue;
    const plan = designPlanFor(runtime.store.goalDir, task);
    let planText = plans.get(plan.rel);
    if (planText === undefined) {
      planText = await runtime.store.plans.read(plan.scope);
      plans.set(plan.rel, planText);
    }
    const resolved = resolveDesign(task, planText, plan.rel);
    if (!resolved.ok) {
      findings.push(...resolved.findings);
      continue;
    }
    if (taskSnapshot.get(slug) === text) continue;
    const body = carryDesign(task.body, resolved.text);
    if (body === task.body) continue;
    await runtime.store.tasks.writeText(slug, replaceTaskBody(text, body));
  }
  return findings;
}
