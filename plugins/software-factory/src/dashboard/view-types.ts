/** Public shapes served by the read-only dashboard API and rendered by its UI. */

import type { DeliveryRow } from "../kernel/delivery-status-types.js";
import type { ReportKind } from "../kernel/reports/types.js";
import type {
  StatusOpenConcern,
  StatusSteer,
  StatusStop,
} from "../kernel/status-triage-types.js";
import type { StatusDocument } from "../kernel/status-types.js";

export type DeliveryState =
  "satisfied" | "planned" | "tbd" | "epic" | "unnamed";

export interface DeliveryRowView extends DeliveryRow {
  state: DeliveryState;
  label: string;
}

export interface RecordConcern {
  id: string;
  kind: string;
  text: string;
  evidence?: string;
  open?: boolean;
  dismiss?: string;
}

export interface RecordEnding {
  ending: string;
  upscope?: string;
  why?: string;
  note?: string;
  wrong?: string;
  wouldHelp?: string;
}

export interface RecordOutcome {
  status?: string;
  summary: string;
  concerns: RecordConcern[];
  forward: string[];
  ending?: RecordEnding;
  verdict?: string;
  changeSummary?: string;
  decision?: string;
  [field: string]: unknown;
}

export interface RecordUsage {
  in: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  out: number;
  reasoningOut: number;
  costUsd?: number;
  listCostUsd?: number;
  harnessCostUsd?: number;
}

export interface RecordModel {
  id: string;
  effort?: string;
}

export interface RecordSession {
  harness?: string;
  id?: string;
  cwd?: string;
  model?: RecordModel;
  retentionTier?: string;
  compacted?: boolean;
  contextTokens?: number;
}

export interface RecordView {
  id: string;
  path: string;
  seq: number;
  iteration: number;
  slug?: string;
  step: string;
  prompt?: string;
  round: number;
  actor: string;
  alias?: string;
  architect?: string;
  model?: RecordModel;
  launchReason?: string;
  launchKind?: string;
  revision?: number;
  base?: string;
  taskHash?: string;
  startedAt?: string;
  endedAt?: string;
  live: boolean;
  ok?: boolean;
  stop?: unknown;
  usage?: RecordUsage;
  transcriptId?: string;
  transcriptAvailable?: boolean;
  transcriptPath?: string;
  session?: RecordSession;
  outcome?: RecordOutcome;
  commit?: string;
  edits?: { files: number; added: number; removed: number };
  testRuns?: number;
  wallMs?: number;
  error?: string;
}

export interface TaskRecordSummary {
  id: string;
  path: string;
  seq: number;
  iteration: number;
  step: string;
  round: number;
  actor: string;
  alias?: string;
  model?: RecordModel;
  live: boolean;
  outcomeStatus?: string;
  outcomeEnding?: RecordEnding;
  outcomeSummary?: string;
  verdict?: string;
  commit?: string;
  transcriptId?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface TaskCause {
  kind?: string;
  detail?: string;
}

export interface TaskView {
  slug: string;
  title: string;
  type?: string;
  kind?: string;
  status: string;
  statusGroup:
    | "open"
    | "merged"
    | "finished"
    | "parked"
    | "superseded"
    | "cancelled"
    | "unknown";
  epic?: string;
  milestone?: string;
  source?: string;
  flow?: string;
  order?: number;
  replaces?: string[];
  design?: string[];
  envNotes?: string[];
  deps: string[];
  dependents: string[];
  missingDeps: string[];
  relatedIntentSlugs: string[];
  concerns: string[];
  fixes: string[];
  revision?: number;
  base?: string;
  tier?: string;
  advisory?: boolean;
  round: number;
  turns: number;
  repairTurns?: number;
  turnMinutes?: number;
  commit?: string;
  cause?: TaskCause;
  record?: string;
  file: string;
  missingFile?: boolean;
  body: string;
  parseError?: string;
  records: TaskRecordSummary[];
}

export interface TaskGraphNode {
  id: string;
  label: string;
  kind: "task" | "milestone" | "external";
  status?: string;
  statusGroup?: string;
  milestone?: string;
  epic?: string;
  title?: string;
}

export interface TaskGraphEdge {
  id: string;
  from: string;
  to: string;
}

export interface TaskGraph {
  nodes: TaskGraphNode[];
  edges: TaskGraphEdge[];
}

export interface HierarchyTask {
  slug: string;
  title: string;
  status: string;
  statusGroup: string;
  kind?: string;
}

export interface MilestoneHierarchy {
  name: string;
  title?: string;
  tasks: HierarchyTask[];
}

export interface EpicHierarchy {
  name: string;
  milestones: MilestoneHierarchy[];
  tasks: HierarchyTask[];
}

export interface TaskHierarchy {
  epics: EpicHierarchy[];
}

export interface MilestoneSummary {
  name: string;
  title?: string;
  after: string[];
  tasks: string[];
}

export interface TasksView {
  goal: string;
  tasks: TaskView[];
  graph: TaskGraph;
  hierarchy: TaskHierarchy;
  epics: { name: string; tasks: string[] }[];
  milestones: MilestoneSummary[];
  counts: Record<string, number>;
  query?: string;
}

export interface TaskDetailView {
  goal: string;
  task: TaskView | null;
  records: RecordView[];
  openConcerns: StatusOpenConcern[];
}

export interface AgentTurn {
  id: string;
  flow: "task" | "goal";
  role: string;
  taskSlug?: string;
  transcriptId?: string;
  record: RecordView;
}

export interface AgentRoleCount {
  role: string;
  count: number;
  live: number;
}

export interface AgentsView {
  agents: AgentTurn[];
  live: AgentTurn[];
  outsideTaskFlow: AgentTurn[];
  roles: AgentRoleCount[];
  query?: string;
}

export interface RecordsListView {
  records: RecordView[];
  query?: string;
}

export interface TranscriptRecordRef {
  id: string;
  path: string;
  slug?: string;
  step: string;
  alias?: string;
  iteration: number;
  round: number;
  live: boolean;
}

export interface TranscriptSummary {
  id: string;
  sessionId: string;
  harness: string;
  launchId?: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  updatedAt: string;
  live: boolean;
  retained: boolean;
  records: TranscriptRecordRef[];
  slug?: string;
  step?: string;
  alias?: string;
  iteration?: number;
  round?: number;
  recordPath?: string;
  taskSlug?: string;
}

export interface TranscriptListView {
  transcripts: TranscriptSummary[];
  query?: string;
}

export interface TranscriptLine {
  index: number;
  kind: string;
  method?: string;
  role?: string;
  text?: string;
  timestamp?: string;
  summary: string;
  raw: string;
  rawBytes: number;
  truncated: boolean;
}

export interface TranscriptDetail {
  transcript: TranscriptSummary;
  lines: TranscriptLine[];
  requestedLines: number;
  startOffset: number;
  bytesRead: number;
  fileBytes: number;
  hasMoreBefore: boolean;
  matched: number;
  query?: string;
}

export interface IterationView {
  iteration: number;
  hasSummary: boolean;
  hasMetrics: boolean;
  summary?: string;
  metrics?: unknown;
  metricsError?: string;
}

export interface DeliveryView {
  hasFile: boolean;
  known: boolean;
  total: number;
  satisfied: number;
  planned: number;
  tbd: number;
  epic: number;
  unnamed: number;
  rows: DeliveryRowView[];
}

export interface OverviewView {
  goal: string;
  generatedAt: string;
  status: StatusDocument | null;
  statusError?: string;
  counts: {
    tasks: {
      total: number;
      open: number;
      pending: number;
      ready: number;
      running: number;
      merged: number;
      finished: number;
      parked: number;
      superseded: number;
      cancelled: number;
    };
    records: {
      total: number;
      live: number;
      agents: number;
      taskRecords: number;
      goalRecords: number;
    };
    transcripts: { total: number; live: number };
    concerns: { open: number; openDebt: number; recorded: number };
    steers: {
      total: number;
      waiting: number;
      routed: number;
      answered: number;
      processed: number;
    };
  };
  delivery: DeliveryView;
  spend: {
    harnessCostUsd: number | null;
    listCostUsd: number | null;
    harnessCostPerMergedTask: number | null;
    listCostPerMergedTask: number | null;
    tokens: number;
    unpricedTurns: number;
  };
  work: StatusDocument["work"] | null;
  activeTasks: TaskView[];
  liveAgents: AgentTurn[];
  latestIteration: {
    iteration: number;
    hasSummary: boolean;
    hasMetrics: boolean;
    summaryExcerpt?: string;
  } | null;
  architect: StatusDocument["architect"] | null;
  stop: StatusStop | null;
  packBytes?: number;
  runLog?: string;
  epics: { name: string; tasks: string[] }[];
  origins: Record<string, number>;
  summons: Record<string, number>;
}

export interface MetricsView {
  goal: string;
  status: StatusDocument | null;
  statusError?: string;
  cost: StatusDocument["cost"] | null;
  work: StatusDocument["work"] | null;
  delivery: DeliveryView;
  iterations: IterationView[];
  goalMetrics?: unknown;
  goalMetricsError?: string;
  origins: Record<string, number>;
  summons: Record<string, number>;
  packBytes?: number;
  runLog?: string;
  stop: StatusStop | null;
}

export interface ConcernView extends StatusOpenConcern {
  taskSlug?: string;
}

export interface ConcernsView {
  concerns: ConcernView[];
  open: number;
  openDebt: number;
  recorded: number;
  query?: string;
}

export interface SteerView extends StatusSteer {
  taskSlug?: string;
}

export interface SteersView {
  steers: SteerView[];
  query?: string;
}

export interface DeliveryListView extends DeliveryView {
  query?: string;
}

export interface ReportView {
  /** File name under the reports folder. */
  name: string;
  /** Which series wrote the report. */
  kind: ReportKind;
  /** ISO time the file name states. */
  at: string;
  /** Goal-relative path of the report file. */
  path: string;
  /** Mechanical trigger line when the report carries one. */
  trigger?: string;
  /** Report Markdown as saved. */
  body: string;
  /** Task slugs the report names, in mention order. */
  tasks: string[];
  /** Concern ids the report names, in mention order. */
  concerns: string[];
  /** Record ids of turns the report names, in mention order. */
  records: string[];
}

export interface ReportsView {
  reports: ReportView[];
  query?: string;
}
