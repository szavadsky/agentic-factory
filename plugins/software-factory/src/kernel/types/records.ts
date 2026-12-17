/** Step records, artifact references and the stores that read them. */

import type { CheckResult } from "../../core/checks/types.js";
import type {
  ModelRef,
  ServedUsage,
  SessionRef,
  Stop,
  TurnAttempt,
  Usage,
} from "../../harness/types.js";
import type { DrainedEpic } from "../dispatch-types.js";
import type { PlanFile, PlanScope } from "../plan-file.js";
import type { BaseFallback, RefMovePlan, SpawnRef } from "../record-types.js";
import type { SlowFastMode } from "./config.js";
import type { ArchitectReason, LaunchKind, StepActor } from "./flow.js";
import type {
  CicdConcernKind,
  DevPipelineOutcome,
  Outcome,
  RecordedOutcome,
} from "./outcome.js";
import type { Cause, CicdIncidentDisposition } from "./state.js";
import type { TaskFile, TaskFileFinding } from "./tasks.js";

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
  /** Incident launches only: why this launch ran again. */
  launchKind?: LaunchKind;
  /** Architect consults only: why this consult ran, from ARCHITECT_REASONS. Absent on records written before the trigger was stamped; status counts those as unknown. */
  launchReason?: ArchitectReason;
  /** Resumed turn: unsplit input is priced as the cached prefix. */
  cachedPrefix?: boolean;
  /** Task hash at dispatch, for the frozen-task check. */
  taskHash?: string;
  /**
   * The task revision this record belongs to. A park carries the revision it
   * ended, so derive can ignore the parks of revisions the task has amended
   * past; absent reads as 0.
   */
  revision?: number;
  /** Integration head (or parked branch tip) the branch started from. */
  base?: string;
  /** The repository this step's work is keyed to; absent for a one-repo project and pre-repo-set records. */
  repo?: string;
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
  /** UTF-8 bytes of the first instruction actually dispatched to the harness (agent steps only); absent when every leg skipped. */
  promptBytes?: number;
  /** UTF-8 bytes of the immediate turn context map that dispatched instruction points to (agent steps only); absent when it carries no map. Legacy records used this field for the iteration pack size. */
  packBytes?: number;
  /** UTF-8 bytes of the iteration context pack a boundary turn read; null when an accounting-aware record measured none, absent on legacy records (whose packBytes held it). */
  iterationPackBytes?: number | null;
  /** Concern ids the pack this turn read carried in its forwarded section; absent on records written before packs recorded it, where applyArchitectTurn instead shows a raise whose record endedAt precedes the boundary moment (same-iteration packprep start, else this turn's start) and is audience-visible. */
  shownConcerns?: string[];
  /** Raw stream transcript in the session store, when the harness keeps one. */
  transcript?: string;
  /** Child agents this step's session spawned: registry order, then transcript-only children by name. */
  spawns?: SpawnRef[];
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
  /** `epic-drains` records only: the epics a dispatch left drained, with their causes. */
  drainedEpics?: DrainedEpic[];
  /** `plan-check-routes` records only: baseline findings the plan-check PM ladder could not fix; non-empty marks the round routed to the architect. */
  planCheckFindings?: string[];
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
  alias?: string;
  model?: ModelRef;
  taskHash?: string;
  /** The task revision this record belongs to; absent reads as 0. */
  revision?: number;
  base?: string;
  /** The repository this step's work is keyed to; absent for a one-repo project and pre-repo-set records. */
  repo?: string;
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
  /** Resumed turn: unsplit input is priced as the cached prefix. */
  cachedPrefix?: boolean;
  /** UTF-8 bytes of the first dispatched instruction and its immediate map; absent when no leg dispatched. */
  promptBytes?: number;
  packBytes?: number;
  /** UTF-8 bytes of the iteration context pack, distinct from the turn map; null when none was measured. */
  iterationPackBytes?: number | null;
  transcript?: string;
  /** Child agents the step's session spawned: registry order, then transcript-only children by name. */
  spawns?: SpawnRef[];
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
  /** The `slow-fast-mode` record only: the mode this launch resolved. */
  slowFastMode?: SlowFastMode;
  /** The `tester` record only: the launch ended before the tester finished. */
  skipped?: true;
  /** Evidence recorded when recovery or dispatch closes an unended record. */
  orphan?: RecordOrphanEvidence;
}

/** Handle for an in-flight turn; the directory exists but has no end. */
export interface TurnRecord {
  dir: string;
  meta: StepRecord;
  /** Absolute path the agent writes its outcome file to. */
  outcomePath: string;
  /** Writes outcome, then end.yaml, then seals the record read-only. */
  finish(end: RecordEnd): Promise<StepRecord>;
}

/**
 * The directory a goal artifact lives in; `goal` owns the files no sub-store does.
 */
type ArtifactArea =
  | "goal"
  | "records"
  | "tasks"
  | "plans"
  | "mailbox"
  | "iterations";

/** One goal artifact, addressed by the store that owns it. */
export interface ArtifactRef {
  readonly area: ArtifactArea;
  /** Path inside the area's directory; empty names that directory. */
  readonly rel?: string;
}

/** One record directory and whether its start/end committed. */
export interface RecordDir {
  /** Directory name, `NNNNN-i<iteration>[-<slug>]-<step>-r<round>`. */
  name: string;
  /** Absolute directory path. */
  path: string;
  started: boolean;
  ended: boolean;
}

/** The files a record directory owns; nothing else is a record. */
type RecordFile = "started.yaml" | "outcome.yaml" | "end.yaml";

export interface RecordStore {
  /** Absolute directory the record owns; prompts and briefs carry it. */
  dir(record: StepRecord): string;
  /** Absolute path of one of the record's files. */
  file(record: StepRecord, name: RecordFile): string;
  /**
   * The reviewer prompt's `checks_log`: the record's own directory, which the
   * store materialized when the record started.
   */
  checksLog(record: StepRecord): string;
  /** Every record directory on disk, in name order. */
  dirs(): Promise<RecordDir[]>;
  /** Includes unfinished records (started, no end); sorted by seq. */
  list(): Promise<StepRecord[]>;
  start(meta: RecordStart): Promise<TurnRecord>;
  append(meta: RecordStart, end: RecordEnd): Promise<StepRecord>;
  /** Writes an end for a record a dead process left open, then seals it. */
  close(name: string, end: RecordEnd): Promise<void>;
  /** Makes an ended record's files read-only. */
  seal(name: string): Promise<void>;
}

export interface TaskStore {
  /** Absolute directory holding the task files. */
  readonly dir: string;
  /** Absolute path of one task file; prompts carry it. */
  path(slug: string): string;
  /** Raw task texts by slug, sorted. */
  texts(): Promise<Map<string, string>>;
  list(): Promise<TaskFile[]>;
  read(slug: string): Promise<TaskFile | null>;
  write(task: TaskFile): Promise<void>;
  /** Writes one file byte for byte: a kernel restore. */
  writeText(slug: string, text: string): Promise<void>;
  /** Restores what a turn changed or created; names the slugs it put back. */
  restore(before: Map<string, string>): Promise<string[]>;
  findings(): Promise<TaskFileFinding[]>;
  /** Quarantines malformed files and records each; one listing's sweep. */
  sweep(iteration: number): Promise<void>;
}

export interface PlanStore {
  /** Absolute path of the goal's plan file; prompts carry it. */
  readonly path: string;
  /** Every plan the register names, goal plan first. */
  registered(): PlanFile[];
  /** The registered plans whose file exists, in register order. */
  existing(): PlanFile[];
  /** Every plan file on disk (goal plus `epics/*.md`), the ownership view. */
  filesOnDisk(): PlanFile[];
  /** A scope's bytes; the goal plan when no scope is named. */
  read(scope?: PlanScope): Promise<string | null>;
  exists(scope?: PlanScope): Promise<boolean>;
  /** Kernel write: declares the path and replaces the file atomically. */
  write(scope: PlanScope, text: string): Promise<void>;
  /** Deletes the plan; absent is a no-op. */
  remove(scope?: PlanScope): Promise<void>;
}

/** The files one iteration directory owns. */
type IterationFile =
  | "context-pack.md"
  | "context-data.json"
  | "summary.md"
  | "digest.md"
  | "assessment.md"
  | "metrics.yaml"
  | "plan-bullets.json";

export interface IterationStore {
  /** Goal-relative path of one iteration file. */
  rel(iteration: number, file: IterationFile): string;
  /** Absolute path of one iteration file; prompts carry it. */
  path(iteration: number, file: IterationFile): string;
  read(iteration: number, file: IterationFile): Promise<string | null>;
  write(iteration: number, file: IterationFile, text: string): Promise<void>;
}

/** The mailbox queues a steer moves through. */
export type MailboxQueue =
  | "inbox"
  | "processed"
  | "outbox"
  | "holds"
  | "quarantine";

export interface MailboxStore {
  /** Absolute holds directory: where the PM writes one file per steer. */
  readonly holds: string;
  /** Absolute quarantine directory for holds that decide nothing. */
  readonly quarantine: string;
  /** Goal-relative path of a queue, or a file in it; prompts carry it. */
  rel(queue: MailboxQueue, name?: string): string;
  /** Reads a queue file; null when absent. */
  read(queue: MailboxQueue, name: string): Promise<string | null>;
  /** Writes a queue file atomically; materializes the queue directory. */
  write(queue: MailboxQueue, name: string, text: string): Promise<void>;
  /** Publishes a steer through the private tmp dir, then renames it in. */
  publish(name: string, text: string): Promise<void>;
  /** Renames between queues; false when the source is gone. */
  move(
    from: MailboxQueue,
    fromName: string,
    to: MailboxQueue,
    toName: string,
  ): Promise<boolean>;
  /** Removes a queue file; absent is a no-op. */
  remove(queue: MailboxQueue, name: string): Promise<void>;
  /** Non-dot files directly in a queue, sorted. */
  files(queue: MailboxQueue): Promise<string[]>;
  /** Sizes of those files, by name, for the inbox settle check. */
  sizes(queue: MailboxQueue): Promise<Map<string, number>>;
}

export interface ArtifactStore {
  readonly goalDir: string;
  /** The store's areas, each owning its files and the paths they live at. */
  readonly records: RecordStore;
  readonly tasks: TaskStore;
  readonly plans: PlanStore;
  readonly mailbox: MailboxStore;
  readonly iterations: IterationStore;
  /**
   * Absolute path of an artifact without touching the disk. Prompts carry it;
   * a writer uses `localPath` so its parent exists.
   */
  pathOf(ref: ArtifactRef): string;
  /** Absolute path of an artifact, its parent directory created. */
  localPath(ref: ArtifactRef): Promise<string>;
  /**
   * Raw directories below are the folder backend's layout, kept for the
   * unchanged suite; kernel modules reach artifacts through the areas above.
   */
  readonly tasksDir: string;
  /** Absolute kernel record directory; `createArtifactStore` keeps it outside `goalDir`. */
  readonly recordsDir: string;
  readonly mailboxDir: string;
  readonly iterationsDir: string;
  ensureLayout(): Promise<void>;
  /** Goal-relative read; null when absent. */
  readFile(rel: string): Promise<string | null>;
  /** Goal-relative write. */
  writeFile(rel: string, text: string): Promise<void>;
  /** Goal-relative directory listing, sorted; empty when absent. */
  listDir(rel: string): Promise<string[]>;
  listTasks(): Promise<TaskFile[]>;
  scanTaskFindings(): Promise<TaskFileFinding[]>;
  sweepTasks(iteration: number): Promise<void>;
  readTask(slug: string): Promise<TaskFile | null>;
  writeTask(task: TaskFile): Promise<void>;
  startRecord(meta: RecordStart): Promise<TurnRecord>;
  appendRecord(meta: RecordStart, end: RecordEnd): Promise<StepRecord>;
  /** Includes unfinished records (started, no end); sorted by seq. */
  listRecords(): Promise<StepRecord[]>;
}
