/** Step records and the fields their start and end settle. */

import type { CheckResult } from "../../core/checks/types.js";
import type { HostPlatform } from "../../core/os/types.js";
import type {
  ModelRef,
  ServedUsage,
  SessionRef,
  Stop,
  TurnAttempt,
  Usage,
} from "../../harness/types.js";
import type { DrainedEpic } from "../dispatch-types.js";
import type { OutputKindName } from "../output-kind-types.js";
import type { BaseFallback, RefMovePlan } from "../record-types.js";
import type { SlowFastMode } from "./config.js";
import type { ArchitectReason, LaunchKind, StepActor } from "./flow.js";
import type {
  CicdConcernKind,
  DevPipelineOutcome,
  Outcome,
  RecordedOutcome,
} from "./outcome.js";
import type { Cause, CicdIncidentDisposition } from "./state.js";

export type { RefMovePlan } from "../record-types.js";

/** Result recorded by the kernel's `dev-pipeline` script for a dev CI/CD concern. */
interface CicdPipelineRecord {
  concernSeq: number;
  kind: CicdConcernKind;
  outcome: DevPipelineOutcome;
  summary: string;
  worktree: string;
  /** Present when the pipeline could not start; the derived concern is advisory (`blocking: false`). Absent on records that ran. */
  couldNotStart?: true;
  /** Present when this raise repeated an owned incident: no pipeline ran, the disposition stands. */
  coalesced?: CicdIncidentDisposition;
}

/** Written by the kernel when a CI/CD incident's repair closed unmerged: files the incident into the concerns funnel as an urgent concern (the record's `outcome.concerns`). */
interface CicdEscalationRecord {
  /** Seq of the record that raised the incident. */
  concernSeq: number;
  /** The repair task that closed unmerged. */
  repairSlug: string;
  /** True when the incident was gating. */
  gating: boolean;
}

/** Process/launch identity stamped on `started.yaml` when a record opens. */
export interface RecordOwner {
  launchId: string;
  pid: number;
  host: string;
  bootId?: string;
  processStartTime?: string;
}

/** Evidence recorded in `end.yaml` when an unended record is closed by recovery or dispatch. */
export interface RecordOrphanEvidence {
  reason: string;
  closedBy: "recovery" | "dispatch";
  checkedAt: string;
}

/** Park records only: agent verdict that parked the task, kept branch and tip. */
export interface ParkEvidence {
  step?: string;
  seq?: number;
  verdict?: string;
  branch?: string;
  commit?: string;
}

/** One rejected PM task edit and the state of its single answer / tech-lead decision. */
export interface PmItemDecision {
  slug: string;
  findings: string[];
  status: "open" | "decided" | "tech-lead-unavailable" | "resolved";
  pmAnswer?: string;
  verdict?: string;
  reason?: string;
}

/** Which call site ran a tech-lead turn; only `wave-end` turns that send work back count as a round. */
export const PLAN_CHECK_ORIGINS = [
  "wave-end",
  "boundary",
  "forced",
  "item-reject",
  "follow-up-review",
  "execution-review",
] as const;
export type PlanCheckOrigin = (typeof PLAN_CHECK_ORIGINS)[number];

/**
 * One append-only record, materialized from `records/<dir>/`: `started.yaml`
 * exists before a turn, `end.yaml` commits it and seals its files read-only,
 * `outcome/<step>.yaml` (legacy: `outcome.yaml`) holds the agent's accepted outcome. Script steps have actor
 * `script` and no outcome, except `steer-routes` and `plan-check-routes`: they store their accepted
 * route maps so the boundary never reads a failed rung's routes.
 */
export interface StepRecord {
  seq: number;
  iteration: number;
  slug?: string;
  step: string;
  /** The retired step name this record's folder carries; in memory only, set when an old record is read. */
  folderStep?: string;
  /** Custom architecture-flow step's prompt name, binding a step id reused across flows to the prompt it ran. */
  prompt?: string;
  /** The output kind the turn delivered; absent on script and legacy records. */
  outputKind?: OutputKindName;
  /** Content revision of the flow definition the record ran under; absent on legacy records. */
  flowRevision?: string;
  round: number;
  actor: StepActor;
  /** Process/launch identity that opened this record; absent on legacy records. */
  owner?: RecordOwner;
  /**
   * The architect that owns this record's work: `main` for goal-level work or
   * an epic's id for epic work.
   */
  architect?: string;
  /** Agent steps only; `model` is the model actually used when reported. */
  alias?: string;
  model?: ModelRef;
  /** Every retry/fallback hop the harness made for this turn. */
  attempts?: TurnAttempt[];
  /**
   * Models the turn actually served, each with its share of the tokens.
   * Measurement only: routing, admission and fallback counts keep the alias.
   */
  served?: ServedUsage[];
  /** Validator findings that triggered outcome reminders, in round order. */
  repairFindings?: string[];
  /**
   * Each repair ask this turn sent, in order: `outcome` for the outcome-only
   * repair, `unfinished` for the finish-the-task ask, `rescue` for the fresh
   * session that reads the branch's work. Old records carry none.
   */
  asks?: RepairAsk[];
  /**
   * Set when the turn delivered after its reminders: the final outcome passed
   * the same checks, so every listed finding is closed.
   */
  repairFindingsResolved?: boolean;
  /** Invocation-narrowing violations of the accepted outcome; advisory only. */
  advisories?: string[];
  /** Incident launches only: why this launch ran again. */
  launchKind?: LaunchKind;
  /** Architect consults only: why this consult ran, from ARCHITECT_REASONS. Absent on records written before the trigger was stamped; status counts those as unknown. */
  launchReason?: ArchitectReason;
  /** Tech lead turns only: which call site ran the check. Absent on legacy records. */
  planCheckOrigin?: PlanCheckOrigin;
  /** Tech lead turns only: waiting follow-up task slugs this turn was asked to judge. Absent on legacy records. */
  followUpReviewSlugs?: string[];
  /** The pending-signal kind a settler turn answered; marks the record as a settler turn. */
  signalKind?: string;
  /** Resumed turn: unsplit input is priced as the cached prefix. */
  cachedPrefix?: boolean;
  /** Task hash at dispatch, for the frozen-task check. */
  taskHash?: string;
  /** Agent turns: whether the turn was asked for the standalone `upscope` answer. Absent on older records. */
  standaloneUpscope?: boolean;
  /**
   * The task revision this record belongs to. A park carries the revision it
   * ended, so derive can ignore the parks of revisions the task has amended
   * past; absent reads as 0.
   */
  revision?: number;
  /** Integration head (or parked branch tip) the branch started from. */
  base?: string;
  /** Pre-turn HEAD commit (primary repo) captured when an agent turn starts. */
  startCommit?: string;
  /** Pre-turn HEAD tree (or per-repo tuple) captured when an agent turn starts. */
  startTree?: string;
  /** Multi-repo only: repoRoot -> pre-turn HEAD commit captured when an agent turn starts. */
  startCommits?: Record<string, string>;
  /** The repository this step's work is keyed to; absent for a one-repo project and pre-repo-set records. */
  repo?: string;
  /** The platform gates were judged on; absent means the host default, fixed per store. */
  platform?: HostPlatform;
  stop?: Stop;
  usage?: Usage;
  /** Priced tokens of this turn's session-end compaction, when the harness reported them. */
  compactUsage?: Usage;
  session?: SessionRef;
  commit?: string;
  /** Git ref moves this step declared and made, in plan order. */
  refMoves?: RefMovePlan[];
  /** Spike finish only: `<commit>:<report path>` in `reportRepo`; absent means the primary repo. */
  report?: string;
  reportRepo?: string;
  /** Intent turn only: the unified diff the turn carried into the goal's intent. */
  diff?: string;
  /** Goal-checkout paths this turn declared it may write; see `RecordStart`. */
  checkoutWrites?: string[];
  /** Field files whose schema field shipped without its description; see `RecordStart`. */
  undescribedFields?: string[];
  /** UTF-8 bytes of the first instruction actually dispatched to the harness (agent steps only); absent when every leg skipped. */
  promptBytes?: number;
  /** Legacy: UTF-8 bytes of the retired turn context map (agent steps only); new agent records carry no map. Old records also used this field for the iteration pack size. */
  packBytes?: number;
  /** UTF-8 bytes of the iteration context pack a boundary turn read; null when an accounting-aware record measured none, absent on legacy records (whose packBytes held it). */
  iterationPackBytes?: number | null;
  /** Concern ids the pack this turn read carried in its forwarded section; absent on records written before packs recorded it, where applyArchitectTurn instead shows a raise whose record endedAt precedes the boundary moment (same-iteration packprep start, else this turn's start) and is audience-visible. */
  shownConcerns?: string[];
  /** Raw stream transcript in the session store, when the harness keeps one. */
  transcript?: string;
  /** Tree of the resulting worktree, the per-step no-progress component. */
  tree?: string;
  /** base-advance only: the integration head's tree at the advance. */
  headTree?: string;
  /** Setup records only: the base fallback for this record. */
  baseFallback?: BaseFallback;
  /** Checks records only: the seq of the judged run whose gate results this record reuses. */
  reusedFrom?: number;
  /**
   * Resolve only: tracked paths the turn changed outside the conflict set.
   * Non-empty sends the reviewable change through the flow's review step
   * before the merge retries; empty lands the resolution on its checks.
   */
  outside?: string[];
  checks?: CheckResult[];
  /**
   * Merge records only: seq of the gate record whose per-test runtimes this
   * landing reports. The map itself is not copied.
   */
  testRuntimesFrom?: number;
  /**
   * Merge records only: implement-branch paths the squash merge result
   * dropped; non-empty means the landing refused the tree.
   */
  droppedDiff?: string[];
  /** Files and lines the turn's commit changed, measured at commit time. */
  edits?: WorkEdits;
  /** Gates run by this record; checks records only. */
  testRuns?: number;
  /** Wall time in ms; checks/commit records stamp the gate/commit run itself. */
  wallMs?: number;
  /** dev-pipeline records only: structured result reported back by the pipeline. */
  cicdPipeline?: CicdPipelineRecord;
  /** Present on the kernel's cicd-escalation record. */
  cicdEscalation?: CicdEscalationRecord;
  outcome?: RecordedOutcome;
  ok?: boolean;
  cause?: Cause;
  /** Park records only: evidence of the agent verdict that parked the task. */
  parkEvidence?: ParkEvidence;
  /** `epic-drains` records only: the epics a dispatch left drained, with their causes. */
  drainedEpics?: DrainedEpic[];
  /** `plan-check-routes` records only: baseline findings the plan-check PM ladder could not fix; non-empty marks the round routed to the architect. */
  planCheckFindings?: string[];
  /** `pm-validate` and `pm-item-decision` records: rejected PM task edits and their decisions. */
  pmItems?: PmItemDecision[];
  /** The `slow-fast-mode` record only: the mode this launch resolved. */
  slowFastMode?: SlowFastMode;
  /** The `tester` record only: the launch ended before the tester finished. */
  skipped?: true;
  /** Present when recovery or dispatch closed an unended record. */
  orphan?: RecordOrphanEvidence;
  startedAt: string;
  endedAt?: string;
}

/** The repair asks a turn may send, in the order it sends them. */
export type RepairAsk = "outcome" | "unfinished" | "rescue";

/** Work one turn committed: files changed plus added/removed lines. */
export interface WorkEdits {
  files: number;
  added: number;
  removed: number;
}

/** Input of one turn/script step, written before the turn starts. */
export interface RecordStart {
  iteration: number;
  slug?: string;
  step: string;
  /** Custom architecture-flow steps stamp the prompt the turn ran. */
  prompt?: string;
  /** The output kind the turn delivered; absent on script and legacy records. */
  outputKind?: OutputKindName;
  /** Content revision of the flow definition the record ran under; absent on legacy records. */
  flowRevision?: string;
  round: number;
  actor: StepActor;
  /**
   * When the work actually began. A live turn omits it and the store stamps
   * now; an append that records work already run passes it so `startedAt`,
   * `endedAt` and `wallMs` span the real window.
   */
  startedAt?: string;
  /** The architect that owns this record's work; see `StepRecord.architect`. */
  architect?: string;
  /** The consult reason stamped at turn start; architect records only, see `StepRecord.launchReason`. */
  launchReason?: ArchitectReason;
  /** Tech lead turns only: which call site ran the check. */
  planCheckOrigin?: PlanCheckOrigin;
  /** Tech lead turns only: waiting follow-up task slugs this turn was asked to judge. */
  followUpReviewSlugs?: string[];
  alias?: string;
  model?: ModelRef;
  /** Agent turns only: field files the effective prompt layers could not render for a schema field. */
  undescribedFields?: string[];
  taskHash?: string;
  /** Settler turns only; see `StepRecord.signalKind`. */
  signalKind?: string;
  /** See `StepRecord.standaloneUpscope`. */
  standaloneUpscope?: boolean;
  /** The task revision this record belongs to; absent reads as 0. */
  revision?: number;
  base?: string;
  /** Pre-turn HEAD commit (primary repo) captured when an agent turn starts. */
  startCommit?: string;
  /** Pre-turn HEAD tree (or per-repo tuple) captured when an agent turn starts. */
  startTree?: string;
  /** Multi-repo only: repoRoot -> pre-turn HEAD commit captured when an agent turn starts. */
  startCommits?: Record<string, string>;
  /** The repository this step's work is keyed to; absent for a one-repo project and pre-repo-set records. */
  repo?: string;
  /** Gate records only: the platform the gates run on; absent means the host default. */
  platform?: HostPlatform;
  /** The session this turn resumes, written before the turn runs so a hard death keeps it. */
  session?: SessionRef;
  /** Merge steps: the planned squash commit, written before the ref moves. */
  commit?: string;
  /** Git ref moves this step will make, declared before the first move. */
  refMoves?: RefMovePlan[];
  /**
   * Goal-checkout paths this turn writes, declared before it starts so a task
   * settling beside it does not read the edit or its commit as its own.
   */
  checkoutWrites?: string[];
  /** Concern ids the pack this turn reads carried in its forwarded section. */
  shownConcerns?: string[];
  /**
   * Owner identity for this record; omitted in normal calls so the store
   * stamps the current launch/process identity.
   */
  owner?: RecordOwner;
  /**
   * Record-relative path the step declares for its outcome file; absent means
   * `outcome/<step>.yaml`. Readers also accept the legacy `outcome.yaml`.
   */
  outcomePath?: string;
}

/** Settled fields written atomically as `end.yaml`. */
export interface RecordEnd {
  /** Set when the harness reports the model actually used (S1 contract). */
  model?: ModelRef;
  stop?: Stop;
  usage?: Usage;
  /** Raw session-end compaction tokens from the settle; the agent turn prices them. */
  compactUsage?: Usage;
  session?: SessionRef;
  /** Set when an unsettled orphan dropped this turn's session so readers must not resume the started session. */
  sessionDropped?: boolean;
  /** Resumed turn: unsplit input is priced as the cached prefix. */
  cachedPrefix?: boolean;
  /** UTF-8 bytes of the first dispatched instruction and its immediate map; absent when no leg dispatched. */
  promptBytes?: number;
  packBytes?: number;
  /** UTF-8 bytes of the iteration context pack, distinct from the legacy packBytes map measure; null when none was measured. */
  iterationPackBytes?: number | null;
  transcript?: string;
  attempts?: TurnAttempt[];
  /** Per-model split of a turn whose harness resolved its model natively. */
  served?: ServedUsage[];
  /** Validator findings that triggered outcome reminders, in round order. */
  repairFindings?: string[];
  /** Each repair ask this turn sent, in order; absent when it sent none. */
  asks?: RepairAsk[];
  /**
   * Set when the turn delivered after its reminders: the final outcome passed
   * the same checks, so every listed finding is closed.
   */
  repairFindingsResolved?: boolean;
  /** Invocation-narrowing violations of the accepted outcome; advisory only. */
  advisories?: string[];
  /** Incident launches only: why this launch ran again. */
  launchKind?: LaunchKind;
  commit?: string;
  /** Git ref moves this step committed, in plan order. */
  refMoves?: RefMovePlan[];
  /** Spike finish only: `<commit>:<report path>` in `reportRepo`; absent means the primary repo. */
  report?: string;
  reportRepo?: string;
  /** Intent turn only: the unified diff the turn carried into the goal's intent. */
  diff?: string;
  tree?: string;
  /** base-advance only: the integration head's tree at the advance. */
  headTree?: string;
  /** Setup records only: the base fallback for this record. */
  baseFallback?: BaseFallback;
  /** Checks records only: the seq of the judged run whose gate results this record reuses. */
  reusedFrom?: number;
  /** Resolve only: paths the turn changed outside the conflict set. */
  outside?: string[];
  checks?: CheckResult[];
  /** Merge records only; see `StepRecord.testRuntimesFrom`. */
  testRuntimesFrom?: number;
  /**
   * Merge records only: implement-branch paths the squash merge result
   * dropped; non-empty means the landing refused the tree.
   */
  droppedDiff?: string[];
  edits?: WorkEdits;
  testRuns?: number;
  wallMs?: number;
  cicdPipeline?: CicdPipelineRecord;
  /** Present on the kernel's cicd-escalation record. */
  cicdEscalation?: CicdEscalationRecord;
  outcome?: Outcome;
  ok?: boolean;
  cause?: Cause;
  /** `epic-drains` records only: the epics a dispatch left drained, with their causes. */
  drainedEpics?: DrainedEpic[];
  /** `plan-check-routes` records only: baseline findings the plan-check PM ladder could not fix; non-empty marks the round routed to the architect. */
  planCheckFindings?: string[];
  /** `pm-validate` and `pm-item-decision` records: rejected PM task edits and their decisions. */
  pmItems?: PmItemDecision[];
  /** The `slow-fast-mode` record only: the mode this launch resolved. */
  slowFastMode?: SlowFastMode;
  /** The `tester` record only: the launch ended before the tester finished. */
  skipped?: true;
  /** Evidence recorded when recovery or dispatch closes an unended record. */
  orphan?: RecordOrphanEvidence;
}
