/** The agent turn's public spec, result and internal turn state. */

import type { z } from "zod";
import type {
  LiveAgents,
  ModelRef,
  ServedUsage,
  SessionRef,
  Stop,
  TurnAttempt,
  TurnResult,
  Usage,
} from "../../harness/types.js";
import type { TurnTarget } from "../flow-context.js";
import type { Timeouts } from "../types/flow.js";
import type { OutcomeExpectation } from "../outcome.js";
import type { pricedServed } from "../pricing.js";
import type {
  KernelRuntime,
  Outcome,
  RecordEnd,
  RecordStart,
  RepairAsk,
  StepRecord,
  TurnRecord,
} from "../types.js";
import type { measurePack } from "./chain.js";

export interface AgentTurnSpec {
  target: TurnTarget;
  cwd: string;
  /** iteration/slug/step/round/taskHash/base; actor, alias, model come from the target. */
  meta: Omit<RecordStart, "actor" | "alias" | "model">;
  vars: Record<string, string>;
  /** Semaphores the step names; the turn holds them around each harness call. */
  semaphores?: readonly string[];
  /** The caller (dispatch admission) already holds this turn's counts. */
  semaphoresHeld?: boolean;
  expectation: OutcomeExpectation;
  /**
   * The step's contract beyond the outcome schema: findings that send the
   * delivered outcome back for repair, like a schema failure. A step whose
   * contract reads artefacts the turn wrote returns them asynchronously.
   */
  validate?: (outcome: Outcome) => string[] | Promise<string[]>;
  /**
   * Implement turns only: renders the fresh-session ask that rescues a turn
   * whose branch holds work but delivered no valid outcome. Returns `null`
   * when the branch carries nothing against its base. The kernel writes the
   * record's outcome path into `vars` before the ask is rendered.
   */
  rescue?: (findings: readonly string[]) => Promise<string | null>;
  /**
   * Task-scoped optional outcome fields to include in the step's filled
   * example (e.g. `cicdConcern` on development implementer turns).
   */
  extraOutcomeFields?: readonly string[];
  /**
   * The task type's output schema; defaults to the kernel outcome schema for
   * kernel turns and legacy tasks.
   */
  outcomeSchema?: z.ZodType<Outcome>;
  /** Completed outcomes of development implement/review steps require `changeSummary`. */
  requireChangeSummary?: boolean;
  /** Adjudicator steps only. */
  requireFindingsForChanges?: boolean;
  /** Outcome fields beyond the base shape whose filled example the prompt shows. */
  exampleFields?: readonly string[];
  /** Review steps only: the last call refuses a `changes` verdict. */
  lastCall?: boolean;
  session?: SessionRef;
  /** A prior session the turn could not resume, so it starts fresh and its ask carries the resume fragment. */
  droppedSession?: SessionRef;
  /**
   * The session was started by another prompt and this turn's resumed
   * template is not written for it, so every leg sends the initial variant.
   * Producers mark known foreign reuse (trivial first implement on the front
   * session).
   */
  foreignSession?: boolean;
  timeouts?: Timeouts;
  /** Outcome reminders after the first attempt; defaults to process `reminders`. */
  repairTurns?: number;
  /**
   * Per-turn adapter options that override the tier's. The omp hierarchy uses
   * it for the transient subarchitect agent definitions; every other adapter
   * ignores keys it does not know.
   */
  opaque?: unknown;
  /** Aborts the turn: the harness child is killed and the turn ends `cancelled`. */
  signal?: AbortSignal;
  /** Steerable harnesses only: the live children handle is passed through. */
  onLive?: (agents: LiveAgents) => void;
  /**
   * Runs after the turn and before the end record commits. `settle` sees the
   * accepted outcome and the live session, so it can compact and return the
   * compacted ref that must be stored (mechanical commits ignore the extras).
   */
  settle?: (
    record: StepRecord,
    outcome: Outcome | undefined,
    session: SessionRef | undefined,
  ) => Promise<RecordEnd>;
  /**
   * The operator aborted the launch: the turn is never settled. `finalizeTurn`
   * skips the settle and the end record, leaving the turn in flight for the
   * relaunch to seal as an interruption and resume.
   */
  interrupted?: () => boolean;
  /**
   * Sleeps out the detector's one settle re-read of the outcome path. Tests
   * inject a recorder instead of waiting.
   */
  sleep?: (ms: number) => Promise<void>;
}

export interface AgentTurnResult {
  record: StepRecord;
  /**
   * Absent when an infra/refusal/cancelled stop ended the turn before delivery,
   * and on an operator-aborted turn, whose delivered result is dropped with it.
   */
  outcome?: Outcome;
  text: string;
  /** The operator aborted the launch: no settle ran and no end record exists. */
  unsettled?: true;
}

export type Tier = TurnTarget["tiers"][number];

/** The worktree's HEAD and porcelain status before the first tier call. */
export interface GitTreeState {
  head: string;
  status: string;
}

export interface ChainState {
  attempts: TurnAttempt[];
  served: ServedUsage[];
  servedOpen: boolean;
  usage: Usage | undefined;
}

export interface ChainResult {
  result: TurnResult;
  endIndex: number;
  attempts: TurnAttempt[];
  usage: Usage;
  served?: ServedUsage[];
}

/**
 * The ask a leg sends: a plain string, or a function that selects the initial
 * variant when `resumes` is false and the resumed variant when the leg
 * actually resumes a session.
 */
export type ChainAsk = string | ((resumes: boolean) => string);

export interface AgentTurnState {
  runtime: KernelRuntime;
  spec: AgentTurnSpec;
  started: TurnRecord;
  outcomePath: string;
  prompt: string;
  promptFor: (resumes: boolean) => string;
  promptBytes: number;
  pack: Awaited<ReturnType<typeof measurePack>>;
  timeouts: Timeouts;
  planWho: string;
  planBefore: string | null;
  deliverable: string;
  repairPrompt: string;
  maxRepairs: number;
  repairs: number;
  outcomeSettled: boolean;
  /** The last settled read returned no outcome and no halted stop ended it. */
  outcomeAbsent: boolean;
  repairFindings: string[];
  /** Each repair ask sent, in order. */
  asks: RepairAsk[];
  lastResult: TurnResult;
  attempts: TurnAttempt[];
  stop: Stop;
  usage: Usage;
  served: ServedUsage[];
  servedOpen: boolean;
  session: SessionRef | undefined;
  text: string;
  tierIndex: number;
  outcome: Outcome | null;
  findings: string[];
}

export interface TurnPreparation {
  prompt: string;
  promptFor: (resumes: boolean) => string;
  promptBytes: number;
  pack: Awaited<ReturnType<typeof measurePack>>;
  timeouts: Timeouts;
  planWho: string;
  planBefore: string | null;
}

export interface TurnPricing {
  actualModel: ModelRef;
  cachedPrefix: boolean | undefined;
  pricedAttempts: TurnAttempt[];
  pricedSplit: ReturnType<typeof pricedServed> | undefined;
  pricedTop: Usage;
  pricedCompact: Usage | undefined;
}
