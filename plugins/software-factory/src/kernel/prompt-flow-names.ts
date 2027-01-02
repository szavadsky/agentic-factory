/** The prompt names a configured step renders, without loading the renderer. */

/** The repair ask a step renders when neither it nor the process names one. */
export const DEFAULT_REPAIR_PROMPT = "delivery-repair";

/** The front classification prompt the kernel selects. */
export const FRONT_TYPE_PROMPT = "front-type";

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
