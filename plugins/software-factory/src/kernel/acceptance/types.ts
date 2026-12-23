/**
 * The data one step's acceptance judges a delivered outcome with. The kernel's
 * post-turn read holds it in memory; `factory validate` reads the copy the
 * kernel wrote into the turn's launch folder. Both run the same checks over it.
 */

import type { PlanReviewOutcome } from "../types.js";
import type { IntentTurn } from "../intent-settle-types.js";
import type { JsonNode } from "../json-schema-types.js";
import type { OutcomeExpectation } from "../outcome.js";
import type { PlanScope } from "../plan-file-types.js";
import type { PmCheck, PmHistory } from "../pm/turn-check-types.js";
import type { RegisterContext } from "../register.js";
import type {
  ArchitectureFlowStep,
  ArtifactStore,
  GoalPaths,
  Limits,
  ProcessConfig,
} from "../types.js";

/** The process config keys the step checks and outcome schemas read. */
export type AcceptanceProcess = Pick<
  ProcessConfig,
  "flows" | "taskTypes" | "ingestion" | "architecture" | "hierarchy"
>;

/** What the step checks need of a runtime; a `KernelRuntime` is one. */
export interface StepEnv {
  store: ArtifactStore;
  configs: { process: AcceptanceProcess };
  paths: Pick<GoalPaths, "goalDir" | "goalCheckout">;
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
    }
  | { kind: "plan-review" }
  | { kind: "plan-return"; findings: PlanReviewOutcome }
  | { kind: "front-types" }
  | { kind: "intent"; turn: IntentTurn }
  | { kind: "infra-incident" };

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

/** The outcome fields this turn's step gates. */
export interface TurnContract {
  expectation: OutcomeExpectation;
  lastCall?: boolean;
  standaloneUpscope?: boolean;
  requireChangeSummary?: boolean;
  requireFindingsForChanges?: boolean;
}

/** The flat outcome schema before and after narrowing to the invocation. */
export interface NarrowingSchemas {
  base: JsonNode;
  narrowed: JsonNode;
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
  pm?: { check: PmCheck; history: PmHistory };
  /** Advisory only: a violation is reported and rejects nothing. */
  narrowing?: NarrowingSchemas;
}
