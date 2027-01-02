/**
 * The data one step's acceptance judges a delivered outcome with. The kernel's
 * post-turn read holds it in memory; `factory validate` reads the copy the
 * kernel wrote into the turn's launch folder. Both run the same checks over it.
 */

import type { IntentTurn } from "../intent-settle-types.js";
import type { OutcomeOffer } from "../invocation-schema-types.js";
import type { OutcomeExpectation } from "../outcome.js";
import type { OutputKindName } from "../output-kind.js";
import type { PlanScope } from "../plan-file-types.js";
import type { PmCheck, PmHistory } from "../pm/turn-check-types.js";
import type { RegisterContext } from "../register.js";
import type {
  ArchitectureFlowStep,
  ArtifactStore,
  GoalPaths,
  Limits,
  PlanReviewOutcome,
  ProcessConfig,
  State,
  TaskKind,
} from "../types.js";

/** The process config keys the step checks and outcome schemas read. */
export type AcceptanceProcess = Pick<
  ProcessConfig,
  "flows" | "taskTypes" | "ingestion" | "architecture" | "hierarchy"
>;

/** What the step checks need of a runtime; a `KernelRuntime` is one. */
export interface StepEnv {
  store: ArtifactStore;
  configs: {
    process: AcceptanceProcess & Partial<Pick<ProcessConfig, "recordsGrant">>;
  };
  /** The offline check knows no records root. */
  paths: Pick<GoalPaths, "goalDir" | "goalCheckout"> &
    Partial<Pick<GoalPaths, "recordsRoot">>;
  limits: Pick<Limits, "parkAmends">;
}

/** One step check beyond the schema and the expectation, over pre-turn data. */
export type StepCheck =
  | {
      kind: "architect-delivery";
      checkout: string;
      depth: 1 | 2;
      tasks: RegisterContext["tasks"];
    }
  | {
      kind: "review-answers";
      packPath: string;
      steps: readonly ArchitectureFlowStep[];
    }
  | { kind: "epic-delivery"; epic: string }
  | {
      kind: "plan-check";
      plans: readonly string[];
      concernIds: ReadonlySet<string>;
      takenSlugs: ReadonlySet<string>;
      followUpReviewSlugs?: ReadonlySet<string>;
    }
  | {
      kind: "execution-review";
      iteration: number;
      queueDir: string;
      taskTexts: Map<string, string>;
      state: State;
      concernIds: ReadonlySet<string>;
    }
  | { kind: "plan-review" }
  | { kind: "plan-return"; findings: PlanReviewOutcome }
  | { kind: "front-types" }
  | { kind: "intent"; turn: IntentTurn }
  | { kind: "infra-incident" }
  | { kind: "concern-dismissals"; concernIds: readonly string[] };

/** The plan a continuing architect turn owes an edit, as it stood before. */
export interface PlanEdit {
  path: string | undefined;
  /** Hash of the pre-turn plan; null when it did not exist. */
  before: string | null;
  who: string;
}

/**
 * A plan snapshot in folder facts. The pre-turn text is packed: the rung check
 * restores it, and it is no context the turn may read (an epic PM sees only its
 * own plan).
 */
export interface StoredPlanSnapshot {
  scope: PlanScope;
  exists: boolean;
  packedText?: string;
}

/** Digests of one task file's exact text, one per form a check compares. */
export interface TaskDigest {
  /** The whole file. */
  text: string;
  /** Every parsed field but `deps`; absent when the file does not parse. */
  rest?: string;
}

/** A PM turn's start-of-turn task texts as the folder's self-check can rebuild them. */
export interface TaskOriginals {
  /** The texts to judge the turn against; unjudged files read as untouched. */
  snapshot: Map<string, string>;
  /** Present with unjudged files: the same texts with those read as edited. */
  asEdited?: Map<string, string>;
  /** Files whose facts carry no digest, left to the kernel. */
  unjudged: string[];
  /** Edited files that gained concerns over a text that cannot be rebuilt. */
  unreadFolds: Set<string>;
}

/** The outcome fields this turn's step gates. */
export interface TurnContract {
  /** Task-leg output kind name; legacy kernel/architecture turns use expectation. */
  output?: OutputKindName;
  /** Legacy kernel/architecture expectation. */
  expectation?: OutcomeExpectation;
  taskKind?: TaskKind;
  lastCall?: boolean;
  standaloneUpscope?: boolean;
}

export interface AcceptanceFacts extends TurnContract {
  step: string;
  /** The turn's record slug; a task slug selects that task's outcome schema. */
  slug?: string;
  /** The kernel parses with the general schema, whatever the step id resolves to. */
  generalSchema?: boolean;
  goalDir: string;
  goalCheckout: string;
  process: AcceptanceProcess;
  parkAmends?: number;
  /** Debt ids a `debtClosed` entry may name. */
  debtIds: ReadonlySet<string>;
  checks: readonly StepCheck[];
  planEdit?: PlanEdit;
  /** A PM ladder turn's rung check, judged after the turn. */
  pm?: {
    check: PmCheck;
    history: PmHistory;
    /** Folder facts only: the task texts the records-root redaction changed. */
    taskDigests?: ReadonlyMap<string, TaskDigest>;
  };
  /**
   * What narrows the outcome schema to this turn. Advisory only: a violation
   * is reported and rejects nothing.
   */
  offer?: OutcomeOffer;
}
