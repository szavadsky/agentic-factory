/** The agent turn's public spec, result and internal turn state. */

import type { z } from "zod";
import type { RunWaitMeter } from "../../core/run-budget.js";
import type {
  LiveTurn,
  ModelRef,
  ServedUsage,
  SessionRef,
  Stop,
  TurnAttempt,
  TurnResult,
  Usage,
} from "../../harness/types.js";
import type { AcceptanceFacts, StepCheck } from "../acceptance/types.js";
import type { TurnTarget } from "../flow-context.js";
import type { TierSlotUse } from "../flow-types.js";
import type { OutcomeExpectation } from "../outcome.js";
import type { OutputKind } from "../output-kind.js";
import type { PmCheck } from "../pm/turn-check-types.js";
import type { pricedServed } from "../pricing.js";
import type { PoolCall, PoolReset } from "../quota-pools-types.js";
import type { Timeouts } from "../types/flow.js";
import type {
  KernelRuntime,
  Outcome,
  RecordEnd,
  RecordStart,
  RepairAsk,
  StepRecord,
  TaskKind,
  TurnRecord,
} from "../types.js";
import type { measurePack } from "./chain.js";
import type { LaunchBaseline } from "./launch-baseline.js";
import type { LaunchFolderSession } from "./launch-folder.js";

export interface AgentTurnSpec {
  target: TurnTarget;
  cwd: string;
  /** Launch folder for this turn, set by the kernel. */
  launchFolder?: string;
  /** iteration/slug/step/round/taskHash/base; actor, alias, model come from the target. */
  meta: Omit<RecordStart, "actor" | "alias" | "model">;
  vars: Record<string, string>;
  /** Semaphores the step names; the turn holds them around each harness call. */
  semaphores?: readonly string[];
  /** Caller holds the turn's bounds and swaps its tier-specific slot before each tier call. */
  tierSlots?: TierSlotUse;
  /** Runs after the harness calls settle and before the `settle` hook, so the caller can swap semaphore slots. */
  beforeSettle?: () => void | Promise<void>;
  /** Task-leg output kind: what the turn delivers and how it is checked. */
  output?: OutputKind;
  /** Legacy kernel/architecture expectation; task turns pass `output`. */
  expectation?: OutcomeExpectation;
  /**
   * The step's contract beyond the outcome schema: findings that send the
   * delivered outcome back for repair, like a schema failure. Pre-turn data,
   * so the launch folder's self-check judges with it too.
   */
  checks?: readonly StepCheck[];
  /** A PM rung's post-turn check: the folder's self-check runs it too. */
  pmCheck?: PmCheck;
  /**
   * Task-scoped optional outcome fields to include in the step's filled
   * example (e.g. `cicdConcern` on development implementer turns).
   */
  extraOutcomeFields?: readonly string[];
  /** Task kind when this turn executes a task-flow step. */
  taskKind?: TaskKind;
  /**
   * The task type's output schema; defaults to the kernel outcome schema for
   * kernel turns and legacy tasks.
   */
  outcomeSchema?: z.ZodType<Outcome>;
  /** Outcome fields beyond the base shape whose filled example the prompt shows. */
  exampleFields?: readonly string[];
  /** Review steps only: the last call refuses a `changes` verdict. */
  lastCall?: boolean;
  session?: SessionRef;
  /** A prior session the turn could not resume, so it starts fresh and its ask carries the resume fragment. */
  droppedSession?: SessionRef;
  /**
   * A prior session existed for this turn but must not be offered to any leg
   * (declined `resumableRef`, crash relaunch); fresh legs select
   * `resumed-denovo` (falling back to `initial`).
   */
  priorSessionDropped?: boolean;
  /**
   * Launch-cause messages appended after the rendered template ask rather than
   * folded into template prose (e.g. steward red-gate notes).
   */
  appendMessages?: readonly string[];
  /**
   * Template names rendered with the turn's prepared vars and appended as cause messages.
   */
  appendTemplates?: readonly string[];
  /**
   * The session was started by another prompt and this turn's resumed
   * template is not written for it, so every leg sends the initial variant.
   * Producers mark known foreign reuse (trivial first implement on the front
   * session).
   */
  foreignSession?: boolean;
  timeouts?: Timeouts;
  /** Queue priority exported to the harness child as FACTORY_LEASE_PRIORITY. */
  leasePriority?: number;
  /** Kernel-owned shared wait log for this turn; set by runAgentTurn. */
  waitsPath?: string;
  /** Outcome reminders after the first attempt; defaults to process `reminders`. */
  repairTurns?: number;
  /** Aborts the turn: the harness child is killed and the turn ends `cancelled`. */
  signal?: AbortSignal;
  /** Aborts a queued semaphore wait without killing an in-flight harness call. */
  waitSignal?: AbortSignal;
  /** Bound on waiting for the turn's machine-wide lease; tests shorten it. */
  leaseWaitMs?: number;
  /** The running turn's handle; text steered into it is delivered as cause messages. */
  onLive?: (turn: LiveTurn) => void;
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
   * Sleeps out the detector's one settle re-read of the outcome path. Tests
   * inject a recorder instead of waiting.
   */
  sleep?: (ms: number) => Promise<void>;
}

export interface AgentTurnResult {
  record: StepRecord;
  /**
   * Absent when an infra/refusal/cancelled stop ended the turn before delivery.
   */
  outcome?: Outcome;
  text: string;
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
  /** Bytes of the first instruction actually dispatched by this chain, if any. */
  firstDispatch?: ChainDispatch;
}

/** What one chain hands each of its legs. */
export interface ChainRun {
  runtime: KernelRuntime;
  spec: AgentTurnSpec;
  outcomePath: string;
  timeouts: Timeouts;
  ask: ChainAsk;
  chainSession: SessionRef | undefined;
  droppedSession: SessionRef | undefined;
  state: ChainState;
  slots: TierSlotUse;
  fallbackCache: { note?: string };
}

/** The picked leg and what earlier legs left it. */
export interface LegStart {
  index: number;
  tier: Tier;
  gate: RunLegGate;
  current: SessionRef | undefined;
  priorSession: SessionRef | undefined;
  previousRefused: boolean;
  noteEdited: boolean;
}

export interface LegRun {
  result: TurnResult;
  resumed: SessionRef | undefined;
  /** The first call refused, whatever its retry did. */
  refused: boolean;
}

export interface ChainResult {
  result: TurnResult;
  endIndex: number;
  attempts: TurnAttempt[];
  usage: Usage;
  served?: ServedUsage[];
  firstDispatch?: ChainDispatch;
}

/** tierProbe is the claimed recovery probe this leg must settle. */
export type LegGate =
  | { kind: "run"; call: PoolCall; tierProbe?: PoolReset }
  | { kind: "skip" }
  | { kind: "stop" };

export type RunLegGate = Extract<LegGate, { kind: "run" }>;

export type PickedLeg =
  | { kind: "run"; index: number; tier: Tier; gate: RunLegGate }
  | { kind: "aborted"; index: number }
  | { kind: "failed"; index: number; result: TurnResult }
  | { kind: "stop"; index: number };

/** One ask rendered for dispatch and the immediate map bytes it points to. */
export interface ChainInstruction {
  prompt: string;
  /** De-novo ask for in-launch lost-resume retries; renders into the same launch folder when called. */
  denovoPrompt?: () => string;
  /** Called once the harness delivered this ask to the model. */
  onDelivered?: () => void;
}

/** Actual first dispatched payload of a turn: UTF-8 bytes of the instruction and its map. */
export interface ChainDispatch {
  promptBytes: number;
}

/**
 * The ask a leg sends: a plain string, an instruction with its map bytes, or a
 * function that selects the initial variant when `resumes` is false and the
 * resumed variant when the leg actually resumes a session. The function also
 * takes the continuation note applied before launch-folder rendering, when there is one; the
 * note is optional so existing string/instruction asks stand unchanged.
 */
export type ChainAsk =
  | string
  | ChainInstruction
  | ((
      resumes: boolean,
      note?: string,
      hadPrior?: boolean,
    ) => string | ChainInstruction);

export interface AgentTurnState {
  runtime: KernelRuntime;
  spec: AgentTurnSpec;
  started: TurnRecord;
  /** Active run time and recorded waits for the whole turn. */
  activeRun?: RunWaitMeter;
  launchFolder: LaunchFolderSession;
  baseline: LaunchBaseline;
  outcomePath: string;
  promptFor: (
    resumes: boolean,
    note?: string,
    hadPrior?: boolean,
  ) => ChainInstruction;
  /** First actually dispatched leg, once one ran; absent when every leg skipped. */
  dispatch?: ChainDispatch;
  pack: Awaited<ReturnType<typeof measurePack>>;
  timeouts: Timeouts;
  /** The pre-turn facts the post-turn read and the folder's self-check share. */
  facts: AcceptanceFacts;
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
  /**
   * Non-rejecting advisories on the delivered outcome: invocation-narrowing
   * violations; rejects nothing.
   */
  advisories: string[];
}

export interface TurnPreparation {
  promptFor: (
    resumes: boolean,
    note?: string,
    hadPrior?: boolean,
  ) => ChainInstruction;
  launchFolder: LaunchFolderSession;
  baseline: LaunchBaseline;
  pack: Awaited<ReturnType<typeof measurePack>>;
  timeouts: Timeouts;
  /** The pre-turn facts the post-turn read and the folder's self-check share. */
  facts: AcceptanceFacts;
}

export interface TurnPricing {
  actualModel: ModelRef;
  cachedPrefix: boolean | undefined;
  pricedAttempts: TurnAttempt[];
  pricedSplit: ReturnType<typeof pricedServed> | undefined;
  pricedTop: Usage;
  pricedCompact: Usage | undefined;
}
