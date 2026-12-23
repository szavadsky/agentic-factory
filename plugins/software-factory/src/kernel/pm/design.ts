/** The PM turn's design selectors: carry selected plan text into derived tasks. */

import type { StepEnv } from "../acceptance/types.js";
import {
  carryDesign,
  designPlanFor,
  hasDesignHeading,
  replaceTaskBody,
  resolveDesign,
} from "../task-design.js";
import { parseTaskFile } from "../tasks.js";
import type { KernelRuntime, State, TaskFile } from "../types.js";

async function designTextFor(
  runtime: StepEnv,
  task: TaskFile,
  plans: Map<string, string | null>,
): Promise<{ text: string } | { findings: string[] }> {
  if (!task.design?.length) {
    return { text: "" };
  }
  const plan = designPlanFor(runtime.store.goalDir, task);
  let planText = plans.get(plan.rel);
  if (planText === undefined) {
    planText = await runtime.store.plans.read(plan.scope);
    plans.set(plan.rel, planText);
  }
  const resolved = resolveDesign(task, planText, plan.rel);
  if (!resolved.ok) {
    return { findings: resolved.findings };
  }
  return { text: resolved.text };
}

/**
 * The design selectors of every live task: a selector that resolves to nothing
 * is a finding the PM repair turn fixes. Removing every selector drops the
 * leftover design block (keeping appended PM sections). A body whose plan/PM
 * boundary is ambiguous is left byte-for-byte unchanged with a finding for the
 * PM repair turn. Every open task's body is re-carried from the current plan
 * text, so a plan edit under an unchanged heading
 * refreshes even tasks this turn did not touch; a body that already matches is
 * left alone. A refresh of a file the turn did not touch is the kernel's own
 * write, so the snapshot takes the written bytes and later diffs judge the
 * turn only on its own edits.
 */
export async function designTaskFiles(
  runtime: StepEnv,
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
    const status = state.tasks[slug]?.status;
    if (status === "merged" || status === "finished" || status === "cancelled")
      continue;
    if (!task.design?.length && !hasDesignHeading(task.body)) continue;
    const resolved = await designTextFor(runtime, task, plans);
    if ("findings" in resolved) {
      findings.push(...resolved.findings);
      continue;
    }
    const designText = resolved.text;
    const touched = taskSnapshot.get(slug) !== text;
    const carried = carryDesign(task.body, designText);
    if (!carried.ok) {
      findings.push(`task "${slug}" design refresh skipped: ${carried.reason}`);
      continue;
    }
    const body = carried.text;
    if (body === task.body) continue;
    const next = replaceTaskBody(text, body);
    await runtime.store.tasks.writeText(slug, next);
    if (!touched) taskSnapshot.set(slug, next);
  }
  return findings;
}
