/** Causes, task state and the actions derived from them. */

import { z } from "zod";
import type { ModelRef } from "../../harness/types.js";
import type { VerdictEditDelta } from "../verdict-edit-types.js";
import type {
  CicdConcernKind,
  ConcernId,
  DevPipelineOutcome,
  ReviewVerdict,
} from "./outcome.js";
import type { ParkEvidence } from "./records.js";
import type { GoalDecision, TaskKind, TaskPhase, TaskStatus } from "./tasks.js";

/**
 * A park or failure cause, closed by `kind`: the kernel switches on it and
 * never on `detail`. `detail` is free text for prompts, summaries and records.
 */
// "containment" and "outside-change" are legacy kinds: accepted on stored records (old goals still parse and their waste/metrics still count), but never produced — snapshot containment enforcement was removed; see NoRestrictionWithoutIntent.
export const causeKindSchema = z.enum([
  "gates",
  "conflict",
  "base-conflict",
  "no-progress",
  "empty-diff",
  "change-requests-exhausted",
  "overflow",
  "infra",
  "setup",
  "containment",
  "outside-change",
  "verdict-edit",
  "integration-moved",
  "budget",
  "steer",
  "already-done",
  "blocked",
  "moot",
  "do-not-integrate",
  "failed",
  "refused",
  "invalid-outcome",
  "merge-failed",
  "quarantine",
  "held",
  "stuck",
  "resume",
  "gate-flake",
  "note",
  "boundary",
  "error",
  "unknown",
]);
export type CauseKind = z.infer<typeof causeKindSchema>;

/**
 * Legacy kinds are accepted but unproduced: record parsing, `parkRoutes` keys
 * and the `records --cause` filter accept them, while producers are typed on
 * `CauseKind` (the current set) only.
 */
const legacyCauseKinds = [
  "infra-repeat",
  "round-limit",
  "review-rejected",
  "upscope",
] as const;
export const storedCauseKindSchema = z.enum([
  ...causeKindSchema.options,
  ...legacyCauseKinds,
]);
export type StoredCauseKind = z.infer<typeof storedCauseKindSchema>;

export const causeSchema = z.object({
  kind: storedCauseKindSchema,
  detail: z.string(),
});
export type Cause = z.infer<typeof causeSchema>;

/**
 * How many launches one flow step's agent spent, kept apart by kind: a glitch
 * or failure is no change request, and each step carries its own bound.
 */
export interface StepLaunches {
  glitches: number;
  changeRequests: number;
  failures: number;
}

/**
 * A mechanical signal a turn raised instead of parking it in the kernel: the
 * settler turn reads it, the branch and the checks log, then decides through
 * its outcome. `evidence` is the sentence the park would have carried.
 */
export interface PendingSignal {
  kind: CauseKind;
  evidence: string;
}

export interface TaskState {
  status: TaskStatus;
  /** The task file's epic, copied so a consumer reading state keeps the owner. */
  epic?: string;
  /** The task file's plan start sequence, copied so dispatch orders ready work across epics. */
  order?: number;
  /** Normalized ordinal of `order` among the plan's distinct finite orders, for lease priority. */
  orderRank?: number;
  /** The task file's milestone, copied so dep consumers resolve milestone deps from state. */
  milestone?: string;
  /** Derived: this task is on hold, so dispatch skips it. */
  onHold?: string;
  /** Derived: this task is deferred, so dispatch skips it for now. */
  deferred?: string;
  /** The task's dependency edges, copied so dispatch can order ready work. */
  deps?: readonly string[];
  /** The parked slug this task continues; its first turn carries the kept branch. */
  base?: string;
  cause?: Cause;
  /** Agent turns spent on this slug, a spend fact only: no bound reads it. */
  turns: number;
  /** An agent turn on this slug has started; dispatch finishes it first. */
  started?: boolean;
  /** Current implementation/review round, 1-based. */
  round: number;
  /** Agent launches by flow step, so one acceptance step never spends another's bound. */
  launches: Record<string, StepLaunches>;
  kind: TaskKind;
  flow: string;
  /** The task file's configured type; dispatch ranks `cicd-repair` first. */
  type?: string;
  /** The type stops the launch for operator promotion instead of running. */
  promote?: boolean;
  phase: TaskPhase;
  commit?: string;
  verdict?: ReviewVerdict;
  /** A derived terminal outcome that still needs its park record. */
  park?: Cause;
  parkEvidence?: ParkEvidence;
  /**
   * A parked task whose kept work landed through a `base` continuation: the
   * slug whose verified merge came after this park. Status and distance read it
   * to stop counting the park.
   */
  supersededBy?: string;
  /** A red gate run sent the task back to implement: the fix turn resumes its session, and only a merged-result fix skips the next review. */
  gateFix?: boolean;
  /** True when this gate-fix turn is the last allowed fix turn before red gates park. */
  gateLastCall?: boolean;
  /** The current turn is the flow's conflict handler. */
  resolving?: boolean;
  /** settler calls this revision ended; the dispatch last-call flag reads it. */
  settlerCalls?: number;
  /** A mechanical signal awaiting its settler turn; the next action is `stopped-task-settler`. */
  pendingSignal?: PendingSignal;
  /** Set after a refused sync is settled: the refused sync stays skipped through non-authoring turns and the next authoring turn's pre-step until an authoring turn has run to clear it. */
  syncRetry?: boolean;
  /** The verdict-edit delta this task carries into its next settler turn. */
  verdictEdit?: VerdictEditDelta;
  /** The latest turn owes gates whose phase is not `checks`. */
  gatesDue?: boolean;
  /** The latest gate repair is re-checking a failed merge landing. */
  mergeRepair?: boolean;
  /** The latest turn is the first zero-edit the debounce reminded. */
  emptyFixStreak?: number;
  /** The next author turn is the one cleanliness follow-up for this revision. */
  cleanlinessRevision?: boolean;
}

export type GoalStatus = "active" | "done" | "blocked";

/** One task row a report lists: the shape status.json writes and the pack lists. */
export interface ReportTask {
  slug: string;
  title: string;
  status: TaskStatus;
  kind: TaskKind;
  epic?: string;
  round: number;
  turns: number;
  commit?: string;
  cause?: Cause;
  /** Set on a park whose kept work landed through a base continuation. */
  supersededBy?: string;
  /** `records/<dir>` of the slug's latest record; absent without records. */
  record?: string;
}

/**
 * The task rows grouped once. `parked` is the live set the goal still counts;
 * `allParked` keeps every park, including the base continuations.
 */
export interface ReportTaskGroups {
  open: ReportTask[];
  /** `pending` and `ready`: a boundary's waiting list. */
  pending: ReportTask[];
  merged: ReportTask[];
  finished: ReportTask[];
  parked: ReportTask[];
  allParked: ReportTask[];
  superseded: ReportTask[];
  cancelled: ReportTask[];
}

/** One open debt with the record that raised it. */
export interface ReportDebt {
  id?: ConcernId;
  text: string;
  evidence?: string;
  /** `slug step rN` of the record that raised it. */
  source: string;
  iteration: number;
  record?: string;
}

/** The one derived view summary, status, dashboard and pack read. */
export interface ReportView {
  tasks: ReportTask[];
  groups: ReportTaskGroups;
  /** The goal's distance: what waits, what parked, what debt stays open. */
  distance: {
    pending: string[];
    parks: string[];
    openDebt: ReportDebt[];
  };
}

/**
 * One epic's derived state. The epic's last completed subarchitect record owns
 * its decision; `done` additionally requires every task in the epic to be
 * terminal, so a task that reopens reopens the epic. An epic without a
 * subarchitect turn (the top architect owns it) closes on its tasks alone.
 */
export interface EpicState {
  /** The epic's task slugs; goal-level tasks appear only in `tasks`. */
  tasks: string[];
  /** The last completed subarchitect decision; absent before the first turn. */
  decision?: GoalDecision;
  /** No subarchitect veto and no task in the epic is open. */
  done: boolean;
}

/**
 * What owns a dev-raised CI/CD incident after its verdict. A repeat raised
 * within the same scope coalesces to it instead of running another pipeline.
 */
export interface CicdIncidentDisposition {
  /** Concern identity the incident was raised under (kind + normalized text). */
  identity: string;
  /** The owner the verdict leaves: a repair task, the verdict record itself, or the concerns funnel after a failed repair (`escalation`). `architect` appears only in records written before the funnel cutover. */
  kind: "escalation" | "task" | "pipeline" | "architect";
  /** Seq of the dev-pipeline record that established the verdict. */
  seq: number;
  /** Seq of the record that took the incident over: the cicd-escalation record (`kind: "escalation"`), or a legacy architect record. */
  resolvedSeq?: number;
  /** Repair task slug (`kind: "task"`). */
  slug?: string;
  /** The standing dev-pipeline verdict. */
  outcome: DevPipelineOutcome;
  /** True when the verdict was an unrunnable pipeline advisory. */
  couldNotStart?: true;
  /** `slug step rN` of the record that first raised the incident. */
  source: string;
  /** Worktree the verdict ran in; the coalesced repeat reports it without running. */
  worktree: string;
}

/** One repeat coalesced to an owned incident, kept visible in status. */
export interface CoalescedCicdConcern {
  /** Seq of the coalescing `dev-pipeline` record. */
  seq: number;
  /** Seq of the development record that repeated the concern. */
  concernSeq: number;
  slug: string;
  step: string;
  /** `slug step rN` of the repeating record. */
  source: string;
  kind: CicdConcernKind;
  summary: string;
  evidence?: string;
  disposition: CicdIncidentDisposition;
}

/** An open goal-branch CI/CD concern: urgent, dispatched first; holds new author turns only while gating (`blocking` absent or true). */
export interface OpenDevCicdConcern {
  /** Seq of the ended development record that raised this concern. */
  concernSeq: number;
  slug: string;
  step: string;
  /** The repository that raised the concern; absent for a one-repo project. */
  repo?: string;
  kind: CicdConcernKind;
  summary: string;
  evidence?: string;
  /** Seq of the ended dev-pipeline record for this concern, if it has run. */
  pipelineSeq?: number;
  pipelineOutcome?: DevPipelineOutcome;
  pipelineSummary?: string;
  /** Whether the incident holds new author turns (checks, merges, QA, review, resolution work, spikes and the CI/CD repair task still go). Only a gating red blocks: `failing` kind on a pipeline that ran. `flaky` and `too-slow` are urgent but never blocking; an unrunnable pipeline is advisory. Absent (legacy records) means blocking. */
  blocking?: boolean;
  /** The emergency repair task the kernel opened when the pipeline reported `cannot close`; the incident stays open until it lands or closes unmerged. */
  repairSlug?: string;
  /** The owned incident this raise repeats; the pipeline coalesces without running. */
  repeatOf?: CicdIncidentDisposition;
}

/** A CI/CD incident whose repair task closed without merging and which has no cicd-escalation record yet: the kernel files it into the concerns funnel as an urgent concern. */
export interface CicdEscalationDue {
  /** Seq of the record that raised the incident. */
  concernSeq: number;
  /** Raising task slug. */
  slug: string;
  kind: CicdConcernKind;
  summary: string;
  evidence?: string;
  pipelineSummary?: string;
  /** The repair task that closed unmerged. */
  repairSlug: string;
  /** Final status of that repair task. */
  repairStatus: "finished" | "parked" | "cancelled";
  /** True when the incident was gating (it blocked development dispatch). */
  gating: boolean;
}

export interface State {
  goal: GoalStatus;
  /** Highest iteration seen in records; 0 before the first boundary turn. */
  iteration: number;
  terminal: boolean;
  /**
   * The current iteration was interrupted before it settled: it decided with
   * ready work left, or it never reached a decision at all; a relaunch resumes
   * it.
   */
  interrupted: boolean;
  /** Present while a dev-raised CI/CD concern holds new author turns. */
  cicdConcern?: OpenDevCicdConcern;
  /** Repeats coalesced to owned incidents: source and disposition stay visible in status. */
  cicdCoalesced?: CoalescedCicdConcern[];
  /** CI/CD incidents due for an urgent concerns-funnel escalation (failed repair, no cicd-escalation record yet). */
  cicdEscalationsDue?: CicdEscalationDue[];
  tasks: Record<string, TaskState>;
  /** Every epic the task files and subarchitect records name. */
  epics: Record<string, EpicState>;
}

/**
 * The resolved leg admission chose: the harness id, the model (effort
 * included) and the quota pool one call draws on. Start matches this identity
 * in the freshly resolved chain instead of re-applying a list index.
 */
export interface AdmittedTier {
  harness: string;
  model: ModelRef;
  subscription?: string;
}

export type Action =
  | {
      kind: "step";
      slug: string;
      step: string;
      round: number;
      /** The leg admission chose; absent is the alias's primary. */
      tier?: AdmittedTier;
    }
  | { kind: "dev-pipeline"; slug: string; concernSeq: number }
  | { kind: "checks"; slug: string }
  | { kind: "merge"; slug: string }
  | { kind: "finish"; slug: string; cause?: Cause }
  | { kind: "park"; slug: string; cause: Cause }
  | { kind: "boundary" }
  | { kind: "exit"; reason: string };
