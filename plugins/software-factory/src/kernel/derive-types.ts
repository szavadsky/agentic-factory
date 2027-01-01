/** The task reduction's public shapes: terminal facts, pending checks, and the reduce state. */

import type {
  Cause,
  FlowDefinition,
  FlowStep,
  ParkEvidence,
  PendingSignal,
  ReviewVerdict,
  StepLaunches,
  StepRecord,
  TaskFile,
  TaskPhase,
  TaskStatus,
} from "./types.js";
import type { VerdictEditDelta } from "./verdict-edit-types.js";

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
  /** An agent turn on this slug has started, ended or not. */
  started: boolean;
  verdict?: ReviewVerdict;
  commit?: string;
  park?: Cause;
  parkEvidence?: ParkEvidence;
  gateFix?: boolean;
  gateLastCall?: boolean;
  /** Consecutive zero-edit gate fixes awaiting their second; the gate skip's reminder guard. */
  emptyFixStreak?: number;
  /** A non-authoring verdict turn's unjudged tree delta awaiting correction or justification. */
  verdictEdit?: VerdictEditDelta;
  /** Settler calls this revision already ended. */
  settlerCalls: number;
  pendingSignal?: PendingSignal;
  /** The current turn is the flow's conflict handler. */
  resolving?: boolean;
  /** A refused sync stays skipped until an authoring turn has run to clear it. */
  syncRetry?: boolean;
}

export interface PendingChecks {
  nextIndex: number;
  mergeAfter: boolean;
  /**
   * An empty fix whose park awaits these checks: green carries on, an
   * identical red parks, a changed set loops the fix. A gate-fix reminder
   * keeps it for a stray run to settle while the phase stays on the fix turn.
   */
  emptyFix?: { step: string; round: number };
}

export interface ReduceContext {
  task: TaskFile;
  flow: FlowDefinition;
  steps: FlowStep[];
  flowIndex: Map<string, number>;
  firstStep: string;
  /** Revision-owned window the loop reduces; launch counts scope to it. */
  owned: readonly StepRecord[];
}

/**
 * How the settler's approve resumes from the point a signal stopped: past the
 * flow step that raised it, retrying the stopped step itself, into the checks
 * it gated, or into a fresh landing. A finish resume ends the task with its
 * report and no merge (an approved landing that made no progress).
 */
export type SignalResume =
  | { kind: "past-step"; index: number }
  | { kind: "retry-step"; step: string }
  | { kind: "checks"; pending: PendingChecks }
  | { kind: "merge" }
  | { kind: "finish" };

export interface ReduceState {
  terminal: TerminalFact | null;
  phase: TaskPhase;
  round: number;
  launches: Record<string, StepLaunches>;
  /** Acceptance calls each flow step ran: one counted turn that judged the tree. */
  calls: Record<string, number>;
  /** Acceptance calls a settler's `changes` bought past a step's own bound, by step. */
  roundGrants: Record<string, number>;
  stepIndex: number;
  verdict?: ReviewVerdict;
  commit?: string;
  park?: Cause;
  parkEvidence?: ParkEvidence;
  gateFix: boolean;
  gateLastCall: boolean;
  gateFixCount: number;
  gateFailure?: string;
  /** Sorted actionable failing names behind the current gate fix. */
  gateRed?: string[];
  /** Consecutive zero-edit gate fixes on an unchanged fingerprint. */
  emptyFixStreak: number;
  /** Tree snapshot behind the empty-fix streak. */
  emptyFixTree?: string;
  /** Gate snapshot behind the empty-fix streak. */
  emptyFixGate?: string[];
  /** Failure snapshot behind the empty-fix streak. */
  emptyFixFailure?: string;
  /** A non-authoring verdict turn's unjudged tree delta awaiting correction or justification. */
  verdictEdit?: VerdictEditDelta;
  /** Judged tree a verdict-edit correction restored; the exemption from repeating its fingerprint is scoped to that round. */
  verdictCorrection?: { tree: string; round: number };
  /** The gate fix came from merged-result gates: green checks merge, skipping review. */
  mergeFix: boolean;
  /** The last review's `changes` still awaits its answer. */
  changesPending: boolean;
  /** The `changes` verdict that started the round: a DAG fix round replays only its upstream. */
  fixSource?: { round: number; step: string };
  /** The fix before the next review answered by replies alone. */
  replyOnlyFix: boolean;
  gatesFailures: number;
  pendingChecks: PendingChecks | null;
  /** The last green task-checks tree. */
  lastChecksTree?: string;
  lastTree?: string;
  /** Tree of the last counted turn. */
  countedTree?: string;
  /**
   * Last settled tree for verdict-edit detection; kernel commits/resolves/syncs
   * advance it without counting as turns (unlike countedTree, which empty-diff
   * detection owns).
   */
  verdictTree?: string;
  creationAdvance: { tree: string; headTree: string } | null;
  seenCountedTurn: boolean;
  turns: number;
  resolveRan: boolean;
  /** The current turn is the configured conflict handler, even if its step is a normal step. */
  resolving: boolean;
  /** Phase id of the flow's configured stuck handler. */
  stuckStepId: string;
  /** A mechanical signal awaiting its settler turn. */
  pendingSignal: PendingSignal | null;
  /** Where the signal stopped the flow; its settler turn's approve resumes there. */
  signalResume: SignalResume | null;
  /** A refused sync stays skipped until an authoring turn has run to clear it. */
  syncRetry: boolean;
  /** The settler signal a pre-turn sync conflict paused; the extra dev turn's end restores it. */
  syncSignal?: { signal: PendingSignal; resume: SignalResume | null };
  seen: Map<string, { step: string; round: number }>;
  lastInfraStep?: string;
  /** Step of the last counted agent crash; a script crash record right after it on the same step is that attempt's dispatch mirror and does not count again. */
  lastAgentCrashStep?: string;
  infraRepeatCount: number;
  /** Settler calls this revision already ended. */
  settlerCalls: number;
  /** A validate-run review already reported structured findings this round. */
  validateHasFindings: boolean;
  /** True when an agent ending (`already-done`) closed the flow before later steps. */
  endedByAgent?: boolean;
}

export type EmptyDiff =
  | { kind: "none" }
  | { kind: "reminder" }
  | { kind: "signal"; evidence: string };
