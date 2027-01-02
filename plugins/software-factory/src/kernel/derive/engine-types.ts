import type { TaskReduction } from "./types.js";
import type {
  Cause,
  FlowDefinition,
  FlowStep,
  GateAdjudication,
  PendingSignal,
  StepRecord,
  TaskFile,
} from "../types.js";

/** A persisted record, classified once so the engine never reads script step names. */
export type FlowEvent = {
  kind:
    | "turn"
    | "commit"
    | "base-advance"
    | "sync"
    | "gate"
    | "landing"
    | "resolved"
    | "cleanliness"
    | "script"
    | "free";
  record: StepRecord;
};

/** One task's flow, indexed once for every event of its history. */
export interface Flow {
  definition: FlowDefinition;
  task: TaskFile;
  steps: FlowStep[];
  index: ReadonlyMap<string, number>;
  /** The configured stuck handler. */
  stuck: FlowStep;
  /** Content revision of the flow definition compiled into this flow. */
  revision: string;
}

/** Task checks owed before the flow moves on. */
export interface PendingGate {
  nextIndex: number;
  mergeAfter: boolean;
  /** A zero-edit repair waiting for these checks to show whether it mattered. */
  emptyFix?: { step: string; round: number };
}

export type Resume =
  | { kind: "checks"; pending: PendingGate }
  | { kind: "retry-step"; step: string }
  | { kind: "past-step"; index: number }
  | { kind: "merge" }
  | { kind: "finish" };

export interface Raised {
  signal: PendingSignal;
  resume: Resume;
}

/**
 * Everything the engine remembers about one task. Values are replaced, never
 * mutated, so a shallow copy is an independent state.
 */
export interface FlowState
  extends Omit<
    TaskReduction,
    | "pendingSignal"
    | "emptyFixStreak"
    | "started"
    | "hold"
    | "finishCause"
    | "gatesDue"
    | "mergeRepair"
    | "cleanlinessRevision"
  > {
  stepIndex: number;
  /** A failure the stuck step could not decide; only the operator moves the task. */
  hold?: string;
  /** The cause an already-done ending records on the finish action. */
  finishCause?: Cause;
  /** A blocked or refused-integration ending waiting for the reviewer. */
  proposed?: { record: StepRecord; cause: Cause };
  /** Closed by an `already-done` ending. */
  ended?: boolean;

  /** The resolve turn whose fast-gate red parks the branch rather than repairing. */
  resolvedRecord?: StepRecord;
  pending: PendingGate | null;
  /** The last record's gate obligation when the phase is not checks. */
  gatesDue?: boolean;
  /** Repair turns spent on red gates. */
  repairs: number;
  /** The repair answers merged-result gates: green checks land without review. */
  mergeRepair: boolean;
  landingReds: number;
  failure?: string;
  failing?: string[];
  /** Tree of the last green task checks. */
  checkedTree?: string;
  /** The tree and failure a first zero-edit repair left behind. */
  emptyFix?: { tree?: string; failing: string[]; failure?: string };
  /** Cleanliness check already fired for this revision; it never repeats. */
  cleanlinessDone?: boolean;
  /** The next author turn is the one cleanliness follow-up. */
  cleanlinessRevision?: boolean;

  signal: Raised | null;
  /** A settler signal paused while a branch-sync conflict gets its turn. */
  paused?: Raised;
  /** The gates signal an old first-red record raised, restored when its settler record answers. */
  skipped?: Raised & { stepIndex: number };

  calls: Readonly<Record<string, number>>;
  grants: Readonly<Record<string, number>>;
  changesPending: boolean;
  replyOnly: boolean;
  findings: boolean;
  fixSource?: { round: number; step: string };
  resolveRan: boolean;

  /** Last committed tree, the tree of the last counted turn, the settled tree. */
  committedTree?: string;
  countedTree?: string;
  settledTree?: string;
  creation: { tree: string; headTree: string } | null;
  counted: boolean;
  correction?: { tree: string; round: number };
  seen: ReadonlyMap<string, { step: string; round: number }>;

  crash?: { step: string; count: number };
  agentCrash?: string;

  /** Checks and landing records, which adjudications answer. */
  gateRecords: readonly StepRecord[];
  /** Latest adjudications since the last checks, and since the last checks or landing. */
  sinceChecks?: GateAdjudication[];
  sinceLanding?: GateAdjudication[];

  /** Round each flow step last completed in, and the rounds that got a verdict. */
  completed: ReadonlyMap<string, number>;
  judged: ReadonlySet<number>;
}
