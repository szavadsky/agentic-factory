/** Prompt names configured by an architecture or PM flow, without loading the renderer. */

import type { ArchitectureFlow, PmFlowStep } from "./types.js";

/** The repair ask a step renders when neither it nor the process names one. */
export const DEFAULT_REPAIR_PROMPT = "delivery-repair";

/** Adds a step's prompt, repair ask and unfinished-turn ask; script-only steps name none. */
export function addPrompt(
  names: Set<string>,
  prompt: string | undefined,
  repairPrompt: string | undefined,
  unfinishedPrompt?: string,
): void {
  if (prompt !== undefined) names.add(prompt);
  if (repairPrompt !== undefined) names.add(repairPrompt);
  if (unfinishedPrompt !== undefined) names.add(unfinishedPrompt);
}

/** Every prompt an architecture flow's steps can render. */
export function architectureFlowPromptNames(
  flows: ArchitectureFlow[],
): Set<string> {
  const names = new Set<string>();
  for (const flow of flows) {
    for (const step of flow.steps) {
      addPrompt(names, step.prompt, step.repairPrompt, step.unfinishedPrompt);
    }
  }
  return names;
}

/** Every prompt a PM flow's custom steps can render. */
export function pmFlowPromptNames(steps: readonly PmFlowStep[]): Set<string> {
  const names = new Set<string>();
  for (const step of steps) {
    addPrompt(names, step.prompt, step.repairPrompt, step.unfinishedPrompt);
  }
  return names;
}
