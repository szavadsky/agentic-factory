/** The prompt-variable contract's shapes: one variable, defined once. */

/** Scope a prompt variable's value is computed at, widest to narrowest. */
export type PromptVarLevel = "launch" | "goal" | "iteration" | "task" | "turn";

/** One prompt variable: its name, its scope level, what its value means, and a sample. */
export interface PromptVarDef {
  name: string;
  level: PromptVarLevel;
  meaning: string;
  sample: string;
}
