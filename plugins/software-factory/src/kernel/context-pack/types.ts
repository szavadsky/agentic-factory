/** The context pack's input and the packs it renders. */

import type { BaseGateState } from "../baseline.js";
import type { CicdSkipEntry } from "../cicd-repair-types.js";
import type { ConcernHistoryPack } from "../concern-history-types.js";
import type { OpenDebt } from "../derive.js";
import type { PackGate } from "../infra.js";
import type { Hold, Steer } from "../mailbox.js";
import type { WasteSpikeProposal } from "../metrics/types.js";
import type { TestRuntimeComparison } from "../test-runtimes-types.js";
import type {
  CoalescedCicdConcern,
  FlowDefinition,
  OpenDevCicdConcern,
  PlanCheckEvidence,
  PlanReviewFinding,
  RecordedConcern,
  State,
  StepRecord,
  TaskFile,
} from "../types.js";
import type { PACK_SECTIONS } from "./sections.js";

/** One pack section key; each section renders as summary plus link, under its pack key. */
export type PackSection = (typeof PACK_SECTIONS)[number];

export interface PackSectionBlock {
  key: string;
  compact: readonly string[];
  /** Always-reserved summary block; optional blocks drop under the total cap. */
  required?: boolean;
}

export interface ForwardedConcern {
  /** Stable identity: the hold file the PM's mark writes and the pack line share it. */
  id: string;
  source: string;
  kind: string;
  text: string;
  evidence?: string;
  /** The decision reason an `architect` disposition carries (an explicit tech lead escalation's reason), so the delivered entry shows why it was sent up. */
  reason?: string;
  /** The decision new evidence reopened, for whoever judges the concern again. */
  earlier?: string;
  /** Repeat count for the same fingerprint, e.g. the same risk raised twice. */
  occurrences?: number;
  /** Every older reference (legacy recorded, ingest, gate recorded) resolving onto `id`; a hold written under one still renders as holding this concern. */
  refs?: readonly string[];
}

/** Whose pack reads a record: the goal's architect or one epic's. */
export type ConcernAudience = { kind: "goal" } | { kind: "epic"; epic: string };

/** The scope a pack reader sees, for filtering records before they render. */
export interface ConcernScope {
  /** Every task, so a record's slug maps to the epic that owns it. */
  tasks?: readonly TaskFile[];
  /** Absent keeps every record, the depth-1 pack. */
  audience?: ConcernAudience;
  /** The PM's hold files: a hold with `closed` retires the concern its name carries. */
  holds?: readonly Pick<Hold, "steer" | "closed" | "closedAt">[];
  /** Configured task flows, so review pushback reads step roles instead of names. */
  flows?: Readonly<Record<string, FlowDefinition>>;
}

/** The latest plan-check turn's report, for the architect that it summoned. */
export interface PlanCheckPack {
  iteration: number;
  verdict: string;
  /** Goal-relative record directory of the check turn; the evidence body stays there. */
  record?: string;
  evidence: PlanCheckEvidence[];
  /** Why the tech lead could not run; absent when it reported normally. */
  reason?: string;
}

/** One drained epic's cause and latest plan-check report, for the goal pack. */
interface EpicPlanCheckPack {
  epic: string;
  /** The drain cause, formatted as the record renders it. */
  cause: string;
  /** The epic's latest report; absent when the tech lead never ran. */
  check?: PlanCheckPack;
}

/** The latest plan-review round's advisory findings, for the next architect turn. */
export interface PlanReviewPack {
  iteration: number;
  /** The reviewer aliases that delivered findings, in run order. */
  reviewers: string[];
  /** Technical concerns; the architect marks them first. */
  technical: PlanReviewFinding[];
  /** Plan-and-dependency notes; numbered after the technical concerns. */
  planNotes: PlanReviewFinding[];
  /** Review attempts that did not run, each naming the step and reason. */
  notRun?: string[];
}

/** One plan-review finding, numbered as the architect marks it. */
export interface NumberedPlanFinding extends PlanReviewFinding {
  /** 1-based across both lists: technical first, then plan notes. */
  number: number;
  kind: "technical" | "planNote";
}

/** A spike's finding: its sealed report, or the outcome summary for a legacy spike. */
export interface SpikeFinding {
  slug: string;
  finding: string;
  /** Finish record's `<commit>:<report path>` ref, set when the spike named a report. */
  report?: string;
  /** Checkout owning `report`'s commit, set whenever `report` is; absent = the primary repo. */
  reportRepo?: string;
  /** True when `finding` is the sealed report text; false when `report` named a copy that did not resolve and `finding` is the fallback/absent outcome summary. */
  reportResolved?: boolean;
}

/**
 * One epic's latest iteration summary, the top pack's link to it and the
 * one-line rollup its `## Epic` section carries.
 */
export interface EpicSummaryRef {
  epic: string;
  /** Absolute path of the summary file the architect reads. */
  path: string;
  /** The summary's one-line rollup; absent when it carries none. */
  rollup?: string;
}

/**
 * One pending steer the intent agent carried into the goal's intent, or tried
 * and failed to carry. The architect plans from the diff and sees the steer
 * itself in the pending list.
 */
export interface IntentChange {
  steer: string;
  /** Goal-relative steer file, for the architect to read beside the diff. */
  relPath: string;
  /** Record id of the intent turn (its directory name, not a path). */
  record: string;
  /** Unified diff the turn carried; absent when it carried nothing. */
  diff?: string;
  /** Why the turn carried nothing; the steer still needs the architect. */
  failure?: string;
}

/**
 * A ready task that started no task turn in the segment before this pack, and
 * what withheld it. Dispatch decides admission from these facts; the pack only
 * reports them, so an aging task cannot stay invisible across boundaries.
 */
export interface ReadyAgingTask {
  slug: string;
  /** Causes in the pack's reporting order; empty when none is recorded. */
  causes: string[];
}

export interface ReadyAgingInput {
  tasks: readonly TaskFile[];
  state: State;
  records: readonly StepRecord[];
  /** The segment whose turns are counted; the pack that reports it follows. */
  segment: number;
  /** Steers still pending: a processed steer's hold no longer decides admission. */
  pendingSteers: readonly string[];
  holds: readonly { steer: string; slugs: readonly string[] }[];
  /** Ready tasks whose next agent step has no live tier, by slug. */
  unavailableAliases?: ReadonlyMap<string, string>;
}

/**
 * A task that raised an upscope: the branch the last agent left, its head, and
 * the outcome that raised it for the architect.
 */
export interface UpscopeEscalation {
  slug: string;
  /** The goal class the architect plans in. */
  class: "bigger";
  branch: string;
  /** The task worktree root; a multi-repo project has one directory per repo under it. */
  worktree: string;
  /** The branch head the last agent record settled on; absent only when no turn committed. */
  head?: string;
  /** The last agent outcome summary, the answer the upscope ask received. */
  summary: string;
  /** The flow concerns the last agent raised beside its answer. */
  concerns: readonly RecordedConcern[];
}

export interface ContextPackInput {
  goal: string;
  iteration: number;
  /** The one epic this pack serves; absent for the goal architect's pack. */
  epic?: string;
  intentPath: string;
  planPath: string;
  checkout: string;
  integrationBranch: string;
  headHash: string;
  /**
   * The commit the goal's integration branch started from, read from the records;
   * absent when none was recorded.
   */
  goalStartHash?: string;
  /**
   * The head the previous iteration's pack recorded, the commit it started from;
   * absent in the first iteration.
   */
  lastIterationHash?: string;
  tasksDir: string;
  previousSummary?: string;
  /** The previous iteration summary's `## Waste` section, carried into the pack. */
  previousWaste?: string;
  /** The previous-run assessor's report; the pack indexes it when the preparer lists the section. */
  assessment?: string;
  /** Absolute path of the assessment file the section names. */
  assessmentPath?: string;
  /** Recurring waste at or above the configured threshold; each is a proposal, never a task. */
  spikeProposals?: WasteSpikeProposal[];
  digestPath?: string;
  tasks: TaskFile[];
  state: State;
  /** Findings of spikes that produced one; the architect plans from them. */
  spikeFindings?: SpikeFinding[];
  /**
   * Each epic's latest summary at or before the previous iteration; the top
   * pack links it beside the epic's rollup. Absent in an epic's own pack.
   */
  epicSummaries?: EpicSummaryRef[];
  running?: string[];
  /** Shallow directory index of the goal checkout, already grouped. */
  codeMap?: string[];
  /** Source and test totals under the code map's roots; absent when the checkout cannot be listed. */
  scope?: CodeScope;
  /** Steers routed to the architect; PM-handled steers are answered elsewhere, never here. */
  steers: Steer[];
  /** The PM's hold per steer; the pack shows each steer's held slugs under it. */
  holds?: {
    steer: string;
    slugs: readonly string[];
    goal: boolean;
    closed?: string;
    closedAt?: string;
  }[];
  /** The PM's routed answers, one line per steer, for architect context. */
  pmAnswers?: string[];
  /** Pending steers the intent agent carried or failed to carry before this pack. */
  intentChanges?: IntentChange[];
  setup: string[];
  /** Resolved config-or-discovered gates with the infra turn's status. */
  gates: PackGate[];
  /** Last recorded pre-flight base run; absent when it was skipped. */
  baseGates?: BaseGateState;
  /** Open dev-raised CI/CD concern keeping development dispatch blocked. */
  cicdConcern?: OpenDevCicdConcern;
  /** Repeats coalesced to owned incidents: source and disposition stay visible. */
  cicdCoalesced?: CoalescedCicdConcern[];
  /** CI/CD skips orphaned by a failed repair or owned by the architect plan. */
  cicdOrphanedSkips?: CicdSkipEntry[];
  /** Recorded CTRF per-test runtime comparison (current vs goal start); absent without CTRF runs. */
  testRuntimes?: TestRuntimeComparison;
  forwarded: ForwardedConcern[];
  /** Every open debt-kind concern, the register's whole content. */
  debts: OpenDebt[];
  /** Absolute path of the goal's kernel-written concern history folder; the pack names it. */
  concernHistoryPath?: string;
  /** Concerns decided since this audience's last plan; the pack keeps the short summary. */
  concernHistory?: ConcernHistoryPack;
  /** Absolute path of the run config the launch loaded; absent when not recorded. */
  runConfigPath?: string;
  /** Pointer to the gate configuration (repo config, plus the goal's infra.yaml for discovered gates). */
  repoConfigPath?: string;
  /** Records with started.yaml but no end.yaml, as paths the architect can drill into. */
  openRecords?: string[];
  /** The goal's latest plan-check report; absent when the goal tech lead never ran. */
  planCheck?: PlanCheckPack;
  /** Each drained epic with its cause and latest plan-check report; absent when none drained. */
  epicPlanChecks?: EpicPlanCheckPack[];
  /** The latest plan-review findings; absent when the reviewer never ran. */
  planReview?: PlanReviewPack;
  /** Ready tasks with no turn in the previous segment; absent before one exists. */
  agedReady?: ReadyAgingTask[];
  /** An unconsumed upscope raise put before the architect (any earlier iteration). */
  escalation?: UpscopeEscalation;
  /**
   * Absolute path of the derived status JSON the pack renders from; the
   * pointer a collapsed section names.
   */
  dataPath?: string;
  /**
   * Sections the preparer chose to carry as one-line entries, as pack keys;
   * absent carries every present section, while paths and any escalation
   * or CI/CD problem always stay.
   */
  packSections?: readonly PackSection[];
}

export interface AgingContext {
  terminal: ReadonlyMap<string, string>;
  segment: number;
  unavailableAliases: ReadyAgingInput["unavailableAliases"];
  /** Milestone members, so a milestone dep reports the member that landed. */
  milestones: ReadonlyMap<string, readonly string[]>;
}

/** Source and test file and line totals under the code map's roots. */
export interface CodeScope {
  roots: string[];
  sourceFiles: number;
  sourceLines: number;
  testFiles: number;
  testLines: number;
}
