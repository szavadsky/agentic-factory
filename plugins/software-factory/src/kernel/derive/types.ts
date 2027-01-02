/** Shapes the derivation reads out of records and returns to callers. */

import type { reduceTask } from "../derive-task.js";
import type { ConcernId } from "../types.js";

/** One debt-kind concern the kernel recorded, with the id ingest assigned it. */
export interface OpenDebt {
  /** `<recordId>#<n>` of the first record that raised the debt; absent on a hand-built record. */
  id?: ConcernId;
  text: string;
  evidence?: string;
  /** `slug step rN` of the first record that raised it. */
  source: string;
  iteration: number;
  seq: number;
  /** The decision new evidence reopened. */
  earlier?: string;
}

export type TaskReduction = ReturnType<typeof reduceTask>;

export interface OrphanReductions {
  slugs: Set<string>;
  reductions: Map<string, TaskReduction>;
}

/** The open debt, and the debt an open task owns: handled below the architect. */
export interface DebtPartition {
  open: OpenDebt[];
  /** Each owned open debt with the open task that owns it. */
  owned: { debt: OpenDebt; slug: string }[];
}
