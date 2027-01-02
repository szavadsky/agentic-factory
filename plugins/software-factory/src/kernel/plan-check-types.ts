/** The plan check's turn and round. */

import type { PlanCheckPmResult } from "./pm.js";
import type { OutageStop } from "./outage-retry.js";
import type { ForwardedConcern } from "./context-pack/types.js";
import type { OpenDebt } from "./derive.js";
import type {
  Outcome,
  PlanCheckEvidence,
  PlanCheckFollowUp,
  PlanCheckOrigin,
  PlanCheckVerdict,
  PmItemDecision,
  State,
} from "./types.js";

/** The concerns, debts and held-back count one tech lead brief lists for an audience. */
export interface TechLeadConcernBatch {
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
  /** Waiting PM follow-up task slugs this tech lead turn must judge. */
  followUpReviewSlugs?: string[];
  /** Which call site ran this check; only `wave-end` turns that send work back spend a round. */
  origin?: PlanCheckOrigin;
  /** A pre-consult check may still have dispatchable work. */
  dagExhausted?: boolean;
}

/** The result of one tech-lead turn: its verdict, or `not run` when it delivered none. */
export type PlanCheckResult = PlanCheckVerdict | "not run";

export interface PlanCheckTurn {
  verdict: PlanCheckResult;
  evidence: PlanCheckEvidence[];
  followUps: PlanCheckFollowUp[];
  outcome?: Outcome;
  /** Why the tech lead did not run; set when `verdict` is `not run`. */
  reason?: string;
  /** An owner-only fault the caller must stop on, never a verdict. */
  infra?: OutageStop;
}

export interface PlanCheckRound {
  turn: PlanCheckTurn;
  /** Follow-up slugs the PM continued; non-empty means dispatch has work. */
  continued: string[];
  /** `checked` when no follow-up PM turn ran; otherwise that ladder's exit. */
  status: PlanCheckPmResult["status"] | "checked";
  /** The tech lead or its PM stopped on infrastructure; empty continued, the caller ends as infra. */
  infra?: OutageStop;
  /** Baseline findings the PM could not fix; `architect` only. */
  findings: string[];
}
