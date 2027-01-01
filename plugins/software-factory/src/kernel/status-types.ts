/** The status snapshot the page and `factory status --json` read. */

import type { ConcernScope } from "./context-pack/types.js";
import type { LeaseStoreStatus } from "../core/lease-store-types.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import type { PriceSource } from "./openrouter.js";
import type { PriceTable } from "./pricing.js";
import type { GoalLockProbe } from "./lock-types.js";
import type {
  StatusMailbox,
  StatusOpenConcern,
  StatusSteer,
  StatusStop,
} from "./status-triage-types.js";
import type { StatusSummary } from "./status-summary.js";
import type { DeliveryRow } from "./delivery-status-types.js";
import type { SummonTrigger, TaskOrigin } from "./origin-metrics-types.js";
import type { PlanDocument } from "./plan-file-types.js";
import type {
  ArtifactStore,
  CoalescedCicdConcern,
  FlowDefinition,
  GateAdjudication,
  GoalStatus,
  ReportTask,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

/** One task as status.json names it, with the record a dashboard can link. */
export type StatusTask = ReportTask;

export interface StatusCost {
  turns: number;
  tokens: number;
  /** Sum of the figures the harnesses reported; null when none reported one. */
  harnessCostUsd: number | null;
  /** OpenRouter list-price equivalent; null when no model is priced. */
  listCostUsd: number | null;
  unpricedTurns: number;
}

/** One recorded gate judgement: the failure, who judged it, and the reason. */
export interface StatusGateAdjudication {
  slug?: string;
  gate: string;
  test?: string;
  repo?: string;
  disposition: GateAdjudication["disposition"];
  evidence: string;
  failure: string;
  reason: string;
  /** The step that recorded the judgement. */
  judge: string;
  seq: number;
  record: string;
}

export interface StatusWork {
  turns: number;
  edits: number;
  addedLines: number;
  removedLines: number;
  testRuns: number;
}

/** The cost and work figures a status build reads and status.json names. */
export type StatusAccount = Pick<StatusDocument, "cost" | "work">;

/** One seq shared by several record dirs; the goal-relative record paths that carry it. */
interface DuplicateSeqEntry {
  seq: number;
  records: string[];
}

/** One architect key decision as status.json names it. */
export interface StatusArchitectDecision {
  decision: string;
  options: string[];
  rationale: string;
}

/** The latest architect report the dashboard renders beside the delivery status. */
export interface StatusArchitect {
  summary: string;
  iteration: number;
  decision?: string;
  record?: string;
  decisions: StatusArchitectDecision[];
  tradeoffs: string[];
}

/** The snapshot `factory status --json` prints and the dashboard reads. */
export interface StatusDocument {
  goal: string;
  status: GoalStatus;
  /** Highest iteration seen in the records. */
  iteration: number;
  /** Iterations recorded so far; equals `iteration` and names the count. */
  iterations: number;
  updatedAt: string;
  /**
   * The one-paragraph status the user reads. A PM turn's summary when one was
   * written; otherwise the kernel's mechanical account, so records never read
   * as an unknown status.
   */
  summary: StatusSummary;
  tasks: {
    open: StatusTask[];
    merged: StatusTask[];
    finished: StatusTask[];
    parked: StatusTask[];
    /**
     * Parks whose kept work landed through a `base` continuation; counted
     * apart from live parks.
     */
    superseded: StatusTask[];
    cancelled: StatusTask[];
  };
  distance: {
    pending: string[];
    parks: string[];
    /** Material open debts counted; undisposed ones listed in `openConcerns`, task-owned under their tasks; bodies live in records. */
    openDebt: number;
  };
  /** Delivered concerns counted, listed nowhere; records remain the archive. */
  recordedConcerns: number;
  /** Last pack's measured bytes from the latest record that stamped one; absent before any pack turn. */
  packBytes?: number;
  /** Open concerns: what the dashboard's default view lists. */
  openConcerns: StatusOpenConcern[];
  /** Recorded gate judgements, each naming the failure, judge and reason. */
  gateAdjudications?: StatusGateAdjudication[];
  /** Repeats coalesced to owned CI/CD incidents: source and disposition stay visible. */
  cicdCoalesced?: CoalescedCicdConcern[];
  /** Every steer the mailbox or a route record names. */
  steers: StatusSteer[];
  /** Tasks by origin: where each task file came from, first match wins. */
  origins: Record<TaskOrigin, number>;
  /** Architect consults by trigger; records predating the stamp count as unknown. */
  summons: Record<SummonTrigger, number>;
  /**
   * Seqs shared by several record dirs (legacy duplicates); absent when every
   * seq is unique. Readers fold the first record per seq, never cross-pair.
   */
  duplicateSeqs?: DuplicateSeqEntry[];
  /** How the last launch stopped; absent while it runs or before the first launch. */
  stop?: StatusStop;
  /** One row per intent slug, read from the goal's delivery status; absent until the architect writes the file. */
  delivery?: DeliveryRow[];
  /** Absolute path of the latest launch log, under the records root; absent before the first launch. */
  runLog?: string;
  cost: {
    harnessCostUsd: number | null;
    listCostUsd: number | null;
    harnessCostPerMergedTask: number | null;
    listCostPerMergedTask: number | null;
    unpricedTurns: number;
    byRole: Record<string, StatusCost>;
    byModel: Record<string, StatusCost>;
  };
  work: {
    turns: number;
    edits: number;
    addedLines: number;
    removedLines: number;
    testRuns: number;
    byRole: Record<string, StatusWork>;
    byModel: Record<string, StatusWork>;
  };
  /** Task slugs grouped by epic; absent when the goal carries no epic. */
  epics?: Record<string, string[]>;
  /** Latest architect report; absent before the first architect turn. */
  /** Latest architect decision summary; absent before the first architect turn. */
  architect?: StatusArchitect;
  /** Active machine-wide leases, waiting requests and max conflicts; absent when the store is empty. */
  leases?: LeaseStoreStatus;
}

export interface StatusInput {
  goal: string;
  state: State;
  tasks: readonly TaskFile[];
  /** The parsed delivery status rows; absent before the file exists. */
  delivery?: DeliveryRow[];
  /** The mailbox queues the dashboard's steer panel reads; absent means none. */
  mailbox?: StatusMailbox;
  /** How the launch that wrote this snapshot stopped; absent while it runs. */
  stop?: StatusStop;
  /** Absolute path of the latest launch log, under the records root; absent before the first launch. */
  runLog?: string;
  records: readonly StepRecord[];
  /** Plans on disk for origin classification; absent reads as no bullets or milestones. */
  plans?: readonly PlanDocument[];
  /** The PM's hold files; a `closed` hold retires its concern from the open views. */
  holds?: ConcernScope["holds"];
  /** Configured task flows, so review pushback reads step roles instead of names. */
  flows?: Readonly<Record<string, FlowDefinition>>;
  /** Step id -> role; the process flows supply it at write time. */
  roleByStep?: Record<string, string>;
  /** OpenRouter price table; absent means the records' own priced usage only. */
  prices?: PriceTable;
  /** Harness model id -> OpenRouter model id, from the run config. */
  priceIds?: Record<string, string>;
  /** Effort levels the run aliases name, for stripping an adapter-kept suffix. */
  effortLevels?: readonly string[];
  /** Cost and work figures the dashboard account panel reads. */
  account?: StatusAccount;
  /** Task slugs with an unended record under a held goal lock; overrides derived status. */
  running?: readonly string[];
  /** Active machine-wide leases, waiting requests and max conflicts; absent when empty. */
  leases?: LeaseStoreStatus;
  /** Injected by tests; production stamps the write time. */
  updatedAt?: string;
}

/** Everything a status refresh needs from the running kernel. */
export interface StatusSource {
  store: ArtifactStore;
  flows: Record<string, FlowDefinition>;
  /** Repo gates resolved for dev CI/CD incident green matching. */
  gateCatalog?: DevCicdGateCatalog;
  priceIds?: Record<string, string>;
  effortLevels?: readonly string[];
  priceSource?: PriceSource;
  /** A free probe means no launch owns the unended records (none running). */
  goalLock?: GoalLockProbe;
}
