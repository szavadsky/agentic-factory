/** Public types of the tech lead's execution review turn and its delivery. */

import type { StepCheck } from "./acceptance/types.js";
import type { Hold } from "./mailbox/types.js";
import type { OutageStop } from "./outage-retry-types.js";
import type {
  ExecutionReview,
  ExecutionReviewConfig,
  FlowDefinition,
  KernelRuntime,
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
  /** Slugs an active steer hold withholds; waiting follow-ups are derived here. */
  held?: ReadonlySet<string>;
}

export interface ExecutionReviewDue {
  due: boolean;
  score: number;
  /** One line for the log naming why he was called. */
  cause?: string;
}

export interface ExecutionReviewBriefInput {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "tasks">;
  holds?: readonly Hold[];
  flows?: Readonly<Record<string, FlowDefinition>>;
}

export interface ExecutionReviewTurnOptions {
  iteration: number;
  cwd: string;
  followUpReviewSlugs?: readonly string[];
}

export interface ExecutionReviewTurnResult {
  completed: boolean;
  record: StepRecord;
  outcome?: Outcome;
  reason?: string;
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

/** Review turn options used by the dispatcher; kept for call sites naming the shape. */
export type ExecutionReviewRuntime = KernelRuntime;
