import type { DevCicdGateCatalog } from "../src/kernel/dev-cicd-types.js";
import type { Departure } from "./replay-flow-types.js";
/** Public shapes for the temporary task-leg replay oracle. */

import type { CicdConcernKind } from "../src/kernel/types/outcome.js";
import type {
  Action,
  Cause,
  DevPipelineOutcome,
  FlowDefinition,
  GoalStatus,
  ParkEvidence,
  PendingSignal,
  ReviewVerdict,
  State,
  StepLaunches,
  StepRecord,
  TaskFile,
  TaskPhase,
  TaskStatus,
} from "../src/kernel/types.js";
import type { VerdictEditDelta } from "../src/kernel/verdict-edit-types.js";

export type ReplayReducer = (
  tasks: TaskFile[],
  records: StepRecord[],
  flows: Record<string, FlowDefinition>,
  gateCatalog?: DevCicdGateCatalog,
  /** Filled by an engine that knows where it leaves today's rules. */
  departures?: Map<string, readonly Departure[]>,
) => State;

export type ReplayDiffCategory =
  | "position"
  | "pending"
  | "counts"
  | "next-action"
  | "effects"
  | "goal"
  | "restart";

export interface ReplayTaskPosition {
  status: TaskStatus;
  phase: TaskPhase;
  round: number;
  gateFix: boolean;
  gateLastCall: boolean;
  syncRetry: boolean;
}

export interface ReplayTaskPending {
  pendingSignal: PendingSignal | null;
  park: Cause | null;
  verdictEdit: VerdictEditDelta | null;
}

export interface ReplayTaskCounts {
  turns: number;
  settlerCalls: number;
  launches: Record<string, StepLaunches>;
}

export interface ReplayTaskEffects {
  commit: string | null;
  cause: Cause | null;
  verdict: ReviewVerdict | null;
  parkEvidence: ParkEvidence | null;
  supersededBy: string | null;
}

export interface ReplayTaskSnapshot {
  position: ReplayTaskPosition;
  pending: ReplayTaskPending;
  counts: ReplayTaskCounts;
  effects: ReplayTaskEffects;
  nextAction: Action | null;
}

export interface ReplayCicdSnapshot {
  slug: string;
  concernSeq: number;
  kind: CicdConcernKind;
  blocking: boolean;
  pipelineOutcome: DevPipelineOutcome | null;
  repairSlug: string | null;
}

export interface ReplayRecordMeta {
  index: number;
  seq: number;
  step: string;
  actor: StepRecord["actor"];
  slug: string | null;
  round: number;
  ended: boolean;
}

export interface ReplaySnapshot extends ReplayRecordMeta {
  goal: GoalStatus;
  iteration: number;
  terminal: boolean;
  interrupted: boolean;
  cicdConcern: ReplayCicdSnapshot | null;
  tasks: Record<string, ReplayTaskSnapshot>;
  actions: Action[];
}

export interface ReplayDifference {
  /** Intent behind a recognized comparison difference. Absent for unexplained drift. */
  intentSlugs?: string[];
  index: number;
  seq: number;
  step: string;
  slug?: string;
  category: ReplayDiffCategory;
  path: string;
  baseline: unknown;
  candidate: unknown;
}

export interface ReplayResult {
  snapshots: ReplaySnapshot[];
  restartDiffs: ReplayDifference[];
  comparisonDiffs: ReplayDifference[];
  ok: boolean;
}

export interface ReplayHistory {
  name: string;
  description: string;
  tasks: TaskFile[];
  flows?: Record<string, FlowDefinition>;
  records: StepRecord[];
}

export interface ReplayOptions {
  gateCatalog?: DevCicdGateCatalog;
  flows?: Record<string, FlowDefinition>;
  baseline?: ReplayReducer;
  candidate?: ReplayReducer;
  checkRestart?: boolean;
}
