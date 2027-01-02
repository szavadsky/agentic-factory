/** Shapes the derivation reads out of records and returns to callers. */

import type {
  ConcernId,
  PendingSignal,
  StepLaunches,
  TaskStatus,
} from "../types.js";
import type {
  Cause,
  ParkEvidence,
  ReviewVerdict,
  TaskPhase,
} from "../types.js";
import type { VerdictEditDelta } from "../verdict-edit-types.js";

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

/** The last terminal fact a slug's records carry. */
export interface TerminalFact {
  status: TaskStatus;
  cause?: Cause;
  commit?: string;
  parkEvidence?: ParkEvidence;
}

export interface TaskReduction {
  terminal: TerminalFact | null;
  phase: TaskPhase;
  round: number;
  launches: Record<string, StepLaunches>;
  turns: number;
  started: boolean;
  verdict?: ReviewVerdict;
  commit?: string;
  park?: Cause;
  parkEvidence?: ParkEvidence;
  gateFix?: boolean;
  gateLastCall?: boolean;
  emptyFixStreak?: number;
  verdictEdit?: VerdictEditDelta;
  settlerCalls: number;
  pendingSignal?: PendingSignal;
  resolving?: boolean;
  syncRetry?: boolean;
  /** A stuck step that could not decide holds the task for the operator. */
  hold?: string;
  /** The finish cause an `already-done` ending records on its finish action. */
  finishCause?: Cause;
  /** The latest turn owes gates whose phase is not `checks` (DAG and repair steps). */
  gatesDue?: boolean;
  /** The latest gate repair is re-checking a failed merge landing. */
  mergeRepair?: boolean;
  /** The next author turn is the one cleanliness follow-up for this revision. */
  cleanlinessRevision?: boolean;
}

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
