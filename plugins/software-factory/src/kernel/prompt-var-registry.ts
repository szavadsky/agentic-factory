/**
 * The one prompt-variable contract: every variable a template can
 * reference, defined once by name, scope level, meaning and sample.
 *
 * Levels nest launch > goal > iteration > task > turn: a variable's
 * value is computed only at its level and is visible to every deeper
 * level. `meaning` describes the value itself, never one prompt's use
 * of it; that stays in the prompt text. `sample` is the value the
 * prompt dry-run renders with, so swapping a fixture for its sample
 * leaves every render byte-identical.
 *
 * The definitions live per level under `prompt-var-registry/`; this
 * file is their aggregated public surface, widest scope first.
 */

import type { PromptVarDef } from "./prompt-var-types.js";
import { GOAL_PROMPT_VARS } from "./prompt-var-registry/goal.js";
import { ITERATION_PROMPT_VARS } from "./prompt-var-registry/iteration.js";
import { LAUNCH_PROMPT_VARS } from "./prompt-var-registry/launch.js";
import { TASK_PROMPT_VARS } from "./prompt-var-registry/task.js";
import { TURN_PROMPT_VARS } from "./prompt-var-registry/turn.js";

export type { PromptVarDef } from "./prompt-var-types.js";

/** Every prompt variable, grouped by level from widest to narrowest scope. */
export const PROMPT_VARS: readonly PromptVarDef[] = [
  ...LAUNCH_PROMPT_VARS,
  ...GOAL_PROMPT_VARS,
  ...ITERATION_PROMPT_VARS,
  ...TASK_PROMPT_VARS,
  ...TURN_PROMPT_VARS,
];
