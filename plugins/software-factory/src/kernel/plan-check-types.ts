/** The plan checker's turn and round. */

import type { PlanCheckPmResult } from "./pm.js";
import type { OutageStop } from "./outage-retry.js";
import type { ForwardedConcern } from "./context-pack/types.js";
import type { OpenDebt } from "./derive.js";
import type {
  Outcome,
  PlanCheckEvidence,
  PlanCheckFollowUp,
  PlanCheckVerdict,
  PmItemDecision,
  State,
} from "./types.js";

/** The concerns, debts and held-back count one checker brief lists for an audience. */
export interface CheckerConcernBatch {
  concerns: ForwardedConcern[];
  debts: OpenDebt[];
  remainder: number;
  ids: Set<string>;
  lines: string;
}

export interface PlanCheckTurnOptions {
  iteration: number;
  round: number;
  state: State;
  epic?: string;
  packPath?: string;
  /** Rejected PM edits whose single PM answer finished and need a decision. */
  rejectedItems?: readonly PmItemDecision[];
}

export interface PlanCheckTurn {
  verdict: PlanCheckVerdict;
  evidence: PlanCheckEvidence[];
  followUps: PlanCheckFollowUp[];
  outcome?: Outcome;
  /** An outage stop the caller must propagate, never a verdict. */
  infra?: OutageStop;
}

export interface PlanCheckRound {
  turn: PlanCheckTurn;
  /** Follow-up slugs the PM continued; non-empty means dispatch has work. */
  continued: string[];
  /** `checked` when no follow-up PM turn ran; otherwise that ladder's exit. */
  status: PlanCheckPmResult["status"] | "checked";
  /** The checker or its PM stopped on infrastructure; empty continued, the caller ends as infra. */
  infra?: OutageStop;
  /** Baseline findings the PM could not fix; `architect` only. */
  findings: string[];
}
