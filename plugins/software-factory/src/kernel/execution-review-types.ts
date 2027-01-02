/** Public types of the tech lead's execution review turn and its delivery. */

import type { StepCheck } from "./acceptance/types.js";
import type { ConcernDerivation } from "./concern-disposition-types.js";
import type { Hold } from "./mailbox/types.js";
import type { OutageStop } from "./outage-retry-types.js";
import type {
  ExecutionReview,
  ExecutionReviewConfig,
  FlowDefinition,
  Outcome,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

export interface ExecutionReviewDueInput {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "tasks">;
  config?: ExecutionReviewConfig;
  holds?: readonly Hold[];
  flows?: Readonly<Record<string, FlowDefinition>>;
  /** PM follow-ups that wait for his approval. */
  followUps: ReadonlySet<string>;
  /** Nothing runs, and nothing but those follow-ups could start. */
  idle: boolean;
}

export interface ExecutionReviewDue {
  score: number;
  /** Why he is called, as one line for the log; absent while no review is due. */
  cause?: string;
}

export interface ExecutionReviewBriefInput {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "tasks">;
  holds?: readonly Hold[];
  derived: ConcernDerivation;
}

export interface ExecutionReviewTurnOptions {
  iteration: number;
  cwd: string;
  /** Tasks dispatch has admitted; their first record may not exist yet. */
  running: ReadonlySet<string>;
}

export interface ExecutionReviewTurnResult {
  record: StepRecord;
  outcome?: Outcome;
  /** A fault only the owner can fix. */
  infra?: OutageStop;
}

export type ReviewCheck = Extract<StepCheck, { kind: "execution-review" }>;
export type ReviewDecision = ExecutionReview["decisions"][number];

export interface ReviewItem {
  slug: string;
  text?: string;
  task?: TaskFile;
  before?: TaskFile;
  decision?: ReviewDecision;
  decisionIndex?: number;
  decisionCount: number;
  parseError?: string;
  rejected: boolean;
}

export interface ExecutionReviewResolution {
  files: Map<string, string>;
  decisions: ReviewDecision[];
  concerns: ExecutionReview["concerns"];
  findings: string[];
}
