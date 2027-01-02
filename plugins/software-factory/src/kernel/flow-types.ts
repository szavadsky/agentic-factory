/** The flow's public shapes: front class, turn targets, sessions, step state and timeouts. */

import { z } from "zod";
import type {
  Harness,
  InfraCause,
  ModelRef,
  SessionRef,
  TurnRequest,
  StopRemedy,
} from "../harness/types.js";
import type { ConflictSnapshot } from "./merge-conflict.js";
import type { DrainController } from "./signals.js";
import type {
  AdmittedTier,
  Cause,
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
  PartialTimeouts,
} from "./types.js";
import type { RepoBranchSync } from "./worktree/types.js";
import type { Release } from "../core/semaphores-types.js";
import type { Lease } from "../core/lease-store-types.js";
import type { TurnLeaseOptions } from "./turn-leases-types.js";

export const classSchema = z
  .object({
    class: z.enum(["trivial", "task", "bigger"]),
    slug: z.string().min(1).optional(),
  })
  .strict();

export type FrontClass = z.infer<typeof classSchema>;

/** The review turn whose ended session is being compacted: step role and 1-based round. */
export interface CompactionReview {
  review: boolean;
  round: number;
}

/** The session a trivial implement turn resumes, or why the task parks instead. */
export type TrivialResume =
  { session: SessionRef; foreign?: boolean } | { cause: Cause };

/** Why a turn is rendered the resume fragment. */
export type ResumeReason = "relaunch" | "fallback" | "trivial";

/** The facts the resume fragment renders; empty strings for the parts a reason does not use. */
export interface ResumeNoteOptions {
  branch?: string;
  worktree?: string;
  /** Every repo's task worktree lines; empty on a one-repo project. */
  worktrees?: string;
  sessionCwd?: string;
  /** What the crash this relaunch resumes says the retry must change. */
  remedy?: StopRemedy;
}

/** One resolved fallback tier: the harness, model, effort and quota pool one call draws on. */
export interface ResolvedTier {
  harness: Harness;
  model: ModelRef;
  effort?: string;
  subscription?: string;
  /** Harness configuration passed through `TurnRequest.opaque`. */
  opaque?: unknown;
}

/** Machine-wide leases one turn holds for its tier calls. */
export interface TierSlotUse {
  /**
   * Takes the machine-wide lease for `tier` now, without waiting; false when
   * its lease set is busy. `options` chooses how the lease is taken.
   */
  tryUseTier(tier: ResolvedTier, options?: TurnLeaseOptions): Promise<boolean>;
  /**
   * Takes the machine-wide lease for `tier`, waiting until it is free;
   * aborting `signal` or a STOP aborts the wait. `options` chooses how the
   * lease is taken.
   */
  useTier(
    tier: ResolvedTier,
    signal?: AbortSignal,
    options?: TurnLeaseOptions,
  ): Promise<void>;
  /** The machine-wide lease currently held for this turn, if any. */
  currentLease(): Lease | undefined;
  /** Releases a per-call slot once a call settles; absent when slots stay held until swapped. */
  releaseAfterCall?: () => void;
}

/** Everything one turn needs to run: the resolved prompt, alias, harness, model and its own limits. */
export interface TurnTarget {
  /** Prompt template the turn renders; the role the agent acts as. */
  prompt: string;
  alias: string;
  /** Repair template the step named; absent renders `delivery-repair`. */
  repairPrompt?: string;
  /** Ask for a turn that settled no outcome at all; absent keeps the repair ask. */
  unfinishedPrompt?: string;
  /** Product the step named; absent derives from the turn's expectation. */
  deliverable?: string;
  harness: Harness;
  model: ModelRef;
  effort?: string;
  subscription?: string;
  /**
   * Effective fallback chain, primary first: tiers whose quota pool is recorded
   * in `exhaustedPools` are dropped, so `[0]` mirrors the fields above. Empty
   * when every tier is exhausted: no call may run, and `unavailable` says why.
   */
  tiers: ResolvedTier[];
  /**
   * Why no tier can serve this turn: every tier's quota pool is exhausted.
   * `harness`, `model` and `opaque` name the chain's last tier for bookkeeping,
   * but a turn must not call it; dispatch defers the work under this cause.
   */
  unavailable?: string;
  /** Chain index `tiers[0]` had in the alias's configured chain before exhausted tiers were dropped; the chain length when none is left. */
  tierOffset: number;
  /** `tiers[0]` holds the session this turn resumes: admission waits for it instead of taking a later leg. */
  sessionHeld?: boolean;
  timeouts?: PartialTimeouts;
  /** Harness configuration passed through `TurnRequest.opaque`. */
  opaque?: unknown;
}

export interface AgentGate {
  open: boolean;
  nextTicket: number;
  /** Ticket of the step action that was admitted and has not yet taken its agent slot. */
  pending?: number;
}

export interface AgentLease {
  release?: Release;
  acquired?: boolean;
}

/** One agent turn's held semaphores, its tier-specific slot and the narrowed target. */
export interface AgentSlotLease extends TierSlotUse {
  target: TurnTarget;
  release: Release;
}

/** The script lease dispatch admission took for an action's initial phase, and the wake callback a mid-action release uses. */
export interface ActionSlotHolds {
  script?: Lease;
  notify?: () => void;
  agentGate?: AgentGate;
  agentTicket?: number;
  agentLease?: AgentLease;
}

export interface TaskMeta {
  iteration: number;
  slug: string;
  round: number;
  revision: number;
  architect?: string;
  flowRevision?: string;
}

/** One repo's merge left in flight for the turn to resolve; `repo` is its directory name and `repoRoot` is its exact root. */
export interface PendingResolve {
  repo: string;
  repoRoot: string;
  head: string;
  paths: string[];
}

/** A pending merge with the worktree and repo it runs in. */
export interface PendingTarget {
  pending: PendingResolve;
  worktree: string;
  repoRoot: string;
}

/** The pre-check/pre-turn sync result: ready, or a conflict. */
export type TaskSync =
  | {
      kind: "ready";
      head: string;
      merged: boolean;
      repos: readonly RepoBranchSync[];
    }
  | {
      kind: "conflict";
      head: string;
      paths: string[];
      repos: readonly RepoBranchSync[];
    }
  | {
      kind: "refused";
      head: string;
      detail: string;
      repos: readonly RepoBranchSync[];
    }
  | {
      kind: "setup-failed";
      head: string;
      detail: string;
      repos: readonly RepoBranchSync[];
    };

export interface TaskActionResult {
  /** The classified fault, unflattened so dispatch can judge its cause. */
  infra?: { cause: InfraCause | "setup"; details?: string; retry?: boolean };
  cancelled?: boolean;
  /** The step found its agent slot busy and was not started. */
  deferred?: boolean;
}

export interface TaskGateRun extends TaskActionResult {
  checks: import("../core/checks/types.js").CheckResult[];
}

type TurnTimeouts = NonNullable<TurnRequest["timeouts"]>;

/** The mutable progress of one step's preparation; helpers fill it in phases. */
export interface StepRun {
  runtime: KernelRuntime;
  /** The launch's drain controller: an aborted turn still settles and commits; the step then reports cancelled. */
  signals?: DrainController;
  task: TaskFile;
  state: TaskState;
  iteration: number;
  step: FlowStep;
  flow: FlowDefinition;
  records: StepRecord[];
  ensured: Job;
  fix: boolean;
  resolveStep: boolean;
  amendedFirstTurn: boolean;
  keptBranch: boolean;
  pendingResolve: PendingResolve[] | null;
  resolveIsCreation: boolean;
  resolveIsFirstTurn: boolean;
  startPoint: string;
  preexisting: Set<string>;
  resolve?: {
    head: string;
    conflicts: string[];
    snapshot: ConflictSnapshot;
  };
  target?: TurnTarget;
  /** The leg admission chose; absent is the alias's primary. */
  tier?: AdmittedTier;
  session?: SessionRef;
  /** The chosen session belongs to another prompt, so the turn sends its initial variant. */
  sessionForeign?: boolean;
  /** The prior session a follow-up could not resume, when one was on record. */
  droppedSession?: SessionRef;
  /** A prior session existed but must not be offered to any leg (crash relaunch). */
  priorSessionDropped?: boolean;
  trivial: boolean;
  /** This step's turn continues one recovery sealed as a bare crash. */
  relaunch: boolean;
  /** What the crash this relaunch resumes says the retry must change. */
  relaunchRemedy?: StopRemedy;
  turnCwd?: string;
  vars?: Record<string, string>;
  baseHash?: string;
  lastCall: boolean;
  timeouts?: TurnTimeouts;
  tracked?: TimeoutTracker;
}

/**
 * A harness turn that outlives the wall bound keeps running after the agent's
 * race synthesizes its timeout result. The tracker sees the orphan the agent
 * abandoned: still pending at settle, or finished past the bound. An adapter
 * that reports timeout promptly (elapsed under the bound) is not an orphan;
 * its writes are final and settle commits them through the kept-outcome rule.
 */
export interface TimeoutTracker {
  harnesses: Harness[];
  timedOut: () => boolean;
  waitSettled: () => Promise<void>;
}

type Job = Awaited<
  ReturnType<typeof import("./worktree.js").ensureTaskWorktree>
>;

export type Opened = { ensured: Job } | { result: TaskActionResult };
