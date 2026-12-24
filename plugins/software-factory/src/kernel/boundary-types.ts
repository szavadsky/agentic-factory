/**
 * The boundary's public shapes: the consult's result and options, the mutable
 * context its phases share, the epic consult and its failure, the recorded
 * hashes a pack carries, one architect turn's result, the spike steer's
 * verdict, the steered hosting contract and a boundary turn's meta.
 */
import type { z } from "zod";
import type { LiveAgents, SubagentInfo } from "../harness/types.js";
import type { AcceptanceFacts } from "./acceptance/types.js";
import type { ArchiveReport } from "./context-archive-types.js";
import type { PackSection } from "./context-pack/types.js";
import type { IntentChange } from "./context-pack.js";
import type { DrainedEpic } from "./dispatch-types.js";
import type { InvocationSchemaContract } from "./invocation-schema-types.js";
import type { Steer } from "./mailbox.js";
import type { PlanFile } from "./plan-file.js";
import type { PlanSnapshot } from "./pm.js";
import type {
  ArchitectReason,
  ArchitectureFlow,
  GoalDecision,
  KernelRuntime,
  Outcome,
  PlanReviewFinding,
  SpawnRef,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

export interface BoundaryResult {
  iteration: number;
  decision: GoalDecision;
  cause?: string;
  /** A PM rung ended on infrastructure: the launch ends as infra, never dispatches. */
  stop?: { cause: string; details?: string };
  /** The operator's stop file halted the boundary before completion. */
  stoppedByFile?: boolean;
  outcome?: Outcome;
  packPath?: string;
  /** Inbox steer ids the architect saw; dispatch must not steer them again. */
  seenSteers: string[];
}

export interface BoundaryOptions {
  relaunch: boolean;
  /** The front turn's iteration; the boundary runs in it instead of starting a new one. */
  iteration?: number;
  /** Goal-relative pack the front prepared; the scripted pack is not rendered. */
  frontPack?: string;
  /** Absolute path of the run config the launch loaded; the pack names it. */
  runConfigPath?: string;
  /**
   * Write this consult's launch digest. Defaults to `relaunch`; a resume always
   * passes false — a repair resume because it already posted its digest, a
   * clean one because it ran none — so the evidence is not gathered twice.
   */
  digest?: boolean;
  /** Test seam; production derives the reason from the consult's own inputs. */
  launchReason?: ArchitectReason;
  /** The previous iteration's epic drains, rendered per epic in the goal pack. */
  drainedEpics?: readonly DrainedEpic[];
}

/** One architect turn's result, kept with the pre-turn snapshots it is judged against. */
interface ArchitectTurnResult {
  record: StepRecord;
  outcome?: Outcome;
}

export interface ConsultContext {
  runtime: KernelRuntime;
  opts: BoundaryOptions;
  /** The flow this consult selected, which names the steps before the architect. */
  flow?: ArchitectureFlow;
  tasks: TaskFile[];
  records: StepRecord[];
  state: State;
  iteration: number;
  plan: PlanFile;
  steers: Steer[];
  seenSteers: string[];
  forArchitect: Steer[];
  /** Epic-scoped steers waiting for their own architect, by epic. */
  forEpicArchitect: Map<string, Steer[]>;
  /** Epics whose steers this iteration's consult already presented or answered. */
  epicSteersAnswered: Set<string>;
  pmAnswers: string[];
  /** Pending steers the intent agent carried (or failed to carry) before this pack. */
  intentChanges?: IntentChange[];
  /** An orchestration step's exhausted outage; the consult ends on it as infra instead of proceeding. */
  infraStop?: { cause: string; details?: string };
  digestPath?: string;
  packRel?: string;
  /** This boundary's archive report; the pack routes its turn-budget reject. */
  archiveReport?: ArchiveReport;
  /** The preparer's full sections, reused when the report pass re-renders the pack. */
  packFullSections?: PackSection[];
  /** The concern ids the goal pack just written carried; absent when no pack was written (a front pack). */
  packShownConcerns?: string[];
  /** Files and plans the architect turn must not have touched or written. */
  tasksBefore?: Map<string, string>;
  plansBefore?: PlanSnapshot[];
  planBefore?: string | null;
  architect?: ArchitectTurnResult;
  /** Epics a steered child already consulted inside the architect's session. */
  steeredDone?: Map<string, EpicConsult>;
  consults?: EpicConsult[];
  /** The flow continues the architect's session after its turn: compaction waits for the last such step. */
  sharedArchitectSession?: boolean;
  /** The last sharing step's settle ran the deferred compaction; the flow's exit must not repeat it. */
  sharedSessionCompacted?: boolean;
  /** Findings custom steps delivered after the architect, for the return turn. */
  stepFindings?: {
    technical: PlanReviewFinding[];
    planNotes: PlanReviewFinding[];
  };
}

export interface EpicConsult {
  epic: string;
  plan: PlanFile;
  changed: boolean;
  /** The turn's outcome, so a steer it answered reaches the mailbox. */
  outcome?: Outcome;
}

export interface ConsultFailure {
  cause: string;
  stop?: { cause: string; details?: string };
}

export interface EpicConsultOptions {
  iteration: number;
  epic: string;
  packRel: string;
  /** The concern ids this consult's pack carried; recorded on its turn. */
  shownConcerns: readonly string[];
  goalPlanFile: PlanFile;
  digestPath?: string;
  records: readonly StepRecord[];
  turn: string;
  /**
   * `report` is the bottom-up pass: the epic reports upward and leaves its plan
   * to the top's direction pass. `direction` is the top-down consult.
   * `parallel` is a drained epic's consult at wave end; its caller already
   * holds the integration lock, so the turn does not take it again.
   */
  pass: "report" | "direction" | "parallel";
}

export interface EpicPackOptions
  extends Omit<EpicConsultOptions, "packRel" | "shownConcerns"> {
  tasks: readonly TaskFile[];
  state: State;
  planText: string;
  /** Only this epic's pending steers; another epic's never appear here. */
  steers?: readonly Steer[];
  runConfigPath?: string;
}

/** The pack's historical hashes: where the goal started and where its last iteration started. */
export interface RecordedPackHashes {
  goalStartHash: string | undefined;
  lastIterationHash: string | undefined;
}

export type SpikeSteerAction = "architect" | "handled" | "skip";

/** One epic's written pack: its goal-relative path and the concern ids it carried. */
export interface EpicPack {
  rel: string;
  shownConcerns: string[];
}

/** One epic's consult, handed to a live child of the architect's session. */
export interface SteeredConsult {
  epic: string;
  plan: PlanFile;
  planBefore: string | null;
  /** What this child's delivery is judged with, as written to its launch folder. */
  facts: AcceptanceFacts;
  /** The offer its narrowing notes are judged against. */
  contract: InvocationSchemaContract;
  name: string;
  outcomePath: string;
  /** The full consult the script steers over IRC. */
  prompt: string;
  /** UTF-8 bytes of the pushed instruction. */
  promptBytes: number;
  /** Absolute path of this child's launch folder. */
  folderPath: string;
  /** The concern ids this child's epic pack carried; recorded on its turn. */
  shownConcerns: string[];
  child?: SubagentInfo;
  /** The child spawns the subarchitect's session reported while hosted. */
  spawns?: SpawnRef[];
  /** A failed registry read that may have left the spawns incomplete. */
  spawnsNote?: string;
}

/** The inputs a consult shares with the hosting preparation. */
export interface SteeredConsultOpts {
  iteration: number;
  turn: string;
  goalPlanFile: PlanFile;
  /** The shared plan text the epic packs render their debts from. */
  planText: string;
  digestPath?: string;
  tasks: readonly TaskFile[];
  state: State;
  records: readonly StepRecord[];
  /** Pending steers per epic: a child sees only its own epic's. */
  steers: ReadonlyMap<string, readonly Steer[]>;
  /** Test seam; production derives the subarchitect kernel outcome schema. */
  outcomeSchema?: z.ZodType<Outcome>;
}

/**
 * The live host's contract: one named child per selected epic, a first consult
 * included, the architect prompt's launch rows and agent definition, and the
 * start/stop pairing around the host turn.
 */
export interface SteeredHosting {
  consults: SteeredConsult[];
  agents: { name: string; markdown: string }[];
  /** Formatted `- epic ...` rows for the `include/architect/subarchitects` partial. */
  subarchitects: string;
  /** Starts the IRC monitor; a child is steered when the registry admits it. */
  start(agents: LiveAgents): void;
  /** Ends the monitor after the owning turn closes and reports why a child was not steered. */
  stop(): Promise<string[]>;
}

export interface BoundaryTurnMeta {
  iteration: number;
  /** The boundary step the turn runs as, e.g. `architect`. */
  step: string;
}
