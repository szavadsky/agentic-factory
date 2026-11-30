/** The record shapes `record.ts` writes. */

/** One gate that went red, then green on the same tree: its red-run failures. */
export interface GateFlake {
  gate: string;
  tests: string[];
}

/**
 * One child agent a step's harness session spawned, as its registry names it:
 * the spawn name, the agent definition it ran, and its transcript when kept.
 */
export interface SpawnRef {
  /** The spawn name the harness assigned; `agent://` addresses it. */
  name: string;
  /** The agent definition the spawn ran (for example `scout` or `task`). */
  kind: string;
  /** The spawn's session/transcript file, when the harness keeps one. */
  transcript?: string;
}
