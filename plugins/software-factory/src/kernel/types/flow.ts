/** Flow, architecture and step definitions. */

/** Built-in ingestion step ids that bind to kernel execution. */
export const BUILTIN_INGESTION_IDS = ["branch", "front"] as const;
export type BuiltinIngestionId = (typeof BUILTIN_INGESTION_IDS)[number];

export type IngestionWhenClass = "trivial" | "task" | "bigger";

/** The alias fields any step-shaped config names. */
export interface RoleAliasRef {
  /** Per-agent role alias; run.yaml's `aliases.<role>` rebinds the step. */
  role?: string;
  /** Declared default alias, used when run.yaml does not define `role`. */
  alias?: string;
}

/** One ingestion step from process config. */
export interface IngestionStepConfig {
  id: string;
  prompt?: string;
  alias?: string;
  role?: string;
  deliverable?: string;
  /** Goal classes this step runs for; absent runs for every class. */
  when?: IngestionWhenClass[];
}

/** What a turn's missing-outcome repair ask renders from. */
export interface RepairSpec {
  /**
   * Prompt template for the in-session repair ask. Absent renders the
   * `delivery-repair` template.
   */
  repairPrompt?: string;
  /**
   * Prompt template for the ask sent when the turn settled no outcome at all
   * (it explored or planned instead of finishing). Absent renders the same
   * outcome-only ask as `repairPrompt`.
   */
  unfinishedPrompt?: string;
  /**
   * The product the turn must deliver, named in the repair ask and the failure
   * finding. Absent names the outcome (or the verdict on a review turn).
   */
  deliverable?: string;
}

/** A step's prompt template and the run-config alias its turns run on. */
export interface TurnSpec extends PromptSpec {
  /** Run-config alias; pre-flight requires every named alias. */
  alias: string;
  role?: string;
}

/**
 * The kernel turns that run outside a configured flow. Their names are the
 * record step vocabulary; process config names a prompt and alias for each.
 * Plan review is the architecture flow, configured by its own block.
 */
export const BOUNDARY_STEPS = [
  "architect",
  "digest",
  "front",
  "intent",
  "packprep",
  "techlead",
  "pm",
  "report",
  "steward",
  "tester",
] as const;
export type BoundaryStep = (typeof BOUNDARY_STEPS)[number];

/** Kernel turns owned by the architecture flow rather than the boundary block. */
export const ARCHITECTURE_STEPS = ["planreview", "planreturn"] as const;

/**
 * The epic architect's consult, run only at hierarchy depth 2. It is not a
 * boundary-block step: it runs on the architect's alias, so no run config
 * needs a second alias, and its records carry `architect: <epic>`.
 */
const HIERARCHY_STEPS = ["subarchitect"] as const;

/** Every kernel turn outside a task flow; none starts a task turn. */
export const KERNEL_STEPS = [
  ...BOUNDARY_STEPS,
  ...ARCHITECTURE_STEPS,
  ...HIERARCHY_STEPS,
] as const;
export type KernelStep = (typeof KERNEL_STEPS)[number];

/** A boundary- or architecture-turn prompt; the alias is named elsewhere. */
interface PromptSpec extends RepairSpec {
  /** Prompt template name under `prompts/`. */
  prompt: string;
  /** Kernel outcome schema name this turn delivers. */
  schema?: string;
}

/**
 * Why a boundary consult ran: a fresh start, prior concerns, a finished
 * iteration, a steer, a relaunch after an interrupt, or the tech lead's call
 * for a brief consult.
 */
export const ARCHITECT_REASONS = [
  "initial",
  "concerns",
  "iteration-done",
  "steer",
  "relaunch",
  "consult",
] as const;
export type ArchitectReason = (typeof ARCHITECT_REASONS)[number];

/** Iteration parity a flow may select on when several flows share a reason. */
export const FLOW_PARITIES = ["even", "odd"] as const;
export type FlowParity = (typeof FLOW_PARITIES)[number];

/** Steps the kernel binds to its own boundary machinery in an architect flow. */
export const BUILTIN_ARCHITECTURE_FLOW_STEPS = [
  "architect",
  "planreview",
  "pm",
] as const;
/**
 * One step of an architect flow. A built-in id runs the kernel's own stage; any
 * other id runs one agent turn and must name its prompt and alias.
 */
export interface ArchitectureFlowStep extends RepairSpec {
  id: string;
  /** Prompt template under `prompts/`; required for a non-built-in step. */
  prompt?: string;
  /** Run-config alias; required for a non-built-in step. */
  alias?: string;
  role?: string;
  /** Kernel outcome schema name this step delivers. */
  schema?: string;
  /** The flow's pack preparer: its outcome names the sections the pack carries. */
  preparesPack?: boolean;
  /**
   * `architect` continues the architect's session in a turn after its own; the
   * step's numbered findings join the plan review's in the architect return.
   */
  session?: "architect";
}

/**
 * One architect flow and the launch reasons that select it. A flow that names a
 * `parity` is preferred on iterations of that parity, so two flows sharing a
 * reason rotate by iteration.
 */
export interface ArchitectureFlow {
  when: ArchitectReason[];
  /** Iteration parity this flow is preferred on; absent runs on either. */
  parity?: FlowParity;
  steps: ArchitectureFlowStep[];
}

/**
 * The plan review flow: who reviews the architect's plan, whether the architect
 * gets one turn on the technical findings before the PM derives tasks, and the
 * steps the consult runs. `planReturn` is required exactly when that turn is
 * allowed.
 */
export interface ArchitectureConfig {
  planReview: PromptSpec;
  /** Run-config aliases; one fresh read-only review turn each, in order. */
  reviewers: string[];
  architectReturn: "on-technical-concerns" | "never";
  planReturn?: PromptSpec;
  /** The consult's step lists, selected by launch reason. */
  flows?: ArchitectureFlow[];
}

/**
 * Today's consult as a configured flow: the architect, its plan review and the
 * PM, selected for every reason but a brief consult, which needs a flow of its
 * own. A config without `architecture.flows` runs it.
 */
export const DEFAULT_ARCHITECTURE_FLOWS: ArchitectureFlow[] = [
  {
    when: ARCHITECT_REASONS.filter((reason) => reason !== "consult"),
    steps: [
      { id: "architect", schema: "architect" },
      { id: "planreview", schema: "plan-review" },
      { id: "pm" },
    ],
  },
];

/** The kernel step a PM flow binds to the PM ladder in its derive turn. */
export const BUILTIN_PM_FLOW_STEPS = ["derive"] as const;

/**
 * One step of the PM flow. `derive` runs the kernel's PM ladder; any other id
 * runs one agent turn and must name its prompt and alias.
 */
export interface PmFlowStep extends RepairSpec {
  id: string;
  /** Prompt template under `prompts/`; required for a non-built-in step. */
  prompt?: string;
  /** Run-config alias; required for a non-built-in step. */
  alias?: string;
  role?: string;
}

/** The PM stage's step list: the derive turn and any configured turns around it. */
export interface PmConfig {
  steps: PmFlowStep[];
}

/** Today's PM stage: the derive ladder and nothing else. */
export const DEFAULT_PM_FLOW_STEPS: PmFlowStep[] = [{ id: "derive" }];

/** Default hierarchy depth. */
export const DEFAULT_HIERARCHY_DEPTH = 2;

/**
 * Hierarchy depth and the epic architect's prompt. Depth 2 is the default:
 * one subarchitect consult per active epic. Depth 1 is one architect. The
 * subarchitect runs on the boundary architect's alias, so only the prompt
 * differs.
 */
export interface HierarchyConfig {
  depth: 1 | 2;
  subarchitect: PromptSpec;
}

/** Git access of a flow step: `read` restores the pre-turn commit after the turn; `write` commits it. */
export type StepGitAccess = "read" | "write";

export interface FlowStep extends RepairSpec {
  id: string;
  /** Non-script steps name their prompt and alias; script steps (`checks`) name neither. */
  prompt?: string;
  alias?: string;
  role?: string;
  /** Git access: `read` discards worktree edits and local commits; `write` commits them. */
  git?: StepGitAccess;
  /** Semaphores this agent step's turns hold; absent holds none beyond its tier's. */
  semaphores?: string[];
  /**
   * Record-relative path this step declares for its outcome file; absent
   * writes `outcome/<id>.yaml`.
   */
  outcomePath?: string;
  /** Role outcome schema name in `OUTCOME_SCHEMAS`; absent derives from step flags. */
  schema?: string;
  /** Review steps carry the verdict contract and consume a review round. */
  review?: boolean;
  /**
   * QA steps carry the accept-or-changes contract, consume the same acceptance
   * round as a review, and gate the tree before the reviewer sees it.
   */
  qa?: boolean;
  /**
   * Review adjudication: this verdict-only step runs after the preceding
   * review's change request, re-judges its findings and may discard them.
   * `all` runs on every change-bearing review cycle; `last` only on the final
   * one. The step must directly follow the review it adjudicates.
   */
  adjudicate?: "last" | "all";
  /**
   * Validate-review reaction: true starts author iteration on surviving
   * findings, false proceeds. Absent is legacy single-review adjudication.
   */
  iterateAuthor?: boolean;
  /**
   * Review, QA and checks steps: how many change requests this step may issue
   * before its call is the last one. Absent means the default (two).
   */
  changes?: StepChanges;
  /** Retired: use `changes` instead. */
  changeRequests?: number;
  /**
   * Run-config aliases the step's later attempts run on after failure-kind
   * launches, in order: the first alternate after the first failure, the
   * second after the second, and the last one for every attempt beyond.
   * The position derives from records, so a relaunch lands on the same alias.
   */
  alternates?: string[];
  /** Escalate to a different alias after a counted number of launches. */
  escalation?: StepEscalation;
  /** How this step's later turn follows the one it repairs; default same-session. */
  followUp?: FollowUp;
  /** Step-level tier bounds (process config); per-alias and run-limits bounds override them per tier. */
  timeouts?: PartialTimeouts;
  /**
   * Steps that must complete before this one becomes ready. Absent on a plain
   * linear flow: the list order is the dependency. Steps keep their list slot
   * as the topological tiebreak, so ready steps keep sequential execution in
   * list order; checks and the merge stay at the flow's end.
   */
  after?: string[];
}

/**
 * How a step's later turn follows the turn it repairs: a fix turn or a review
 * round after the first.
 */
export interface FollowUp {
  mode: "same-session" | "de-novo" | "different-model";
  /**
   * Run-config alias the later turn runs on when mode is `different-model`; the
   * prompt stays the step's, so a retry changes the model, not the role.
   */
  alias?: string;
  /**
   * `different-model` only: resume the step's last session across the switch
   * when the portability graph admits it; otherwise the turn starts de novo.
   * Absent starts de novo, like a plain model switch.
   */
  keepSession?: boolean;
}

/**
 * Escalation for a step: after `afterLaunches` counted launches of this step,
 * later turns run on `alias`.
 */
interface StepEscalation {
  /** Counted launches after which later turns escalate. */
  afterLaunches: number;
  /** Run-config alias later turns run on. */
  alias: string;
}

/** Change-request budget and answer target of a step that sends work back. */
interface StepChanges {
  /** How many change requests this step may issue before its call is the last one. */
  max: number;
  /** Step id that answers this step's change requests; absent names the first step. */
  to?: string;
}

/** Flow trouble targets: the steps that answer a conflict, a red gate or a stuck flow. */
export interface FlowTargets {
  conflict?: FlowStep;
  red?: FlowStep;
  stuck?: FlowStep;
}

export interface FlowDefinition {
  steps: FlowStep[];
  /** Trouble targets selected by the flow's `on` settings. */
  on?: FlowTargets;
  /**
   * Flow-shape flag the loader sets: a config that names any `after` edge.
   * Derive and gate dispatch only branch on it; a plain listing keeps the
   * linear machine byte for byte.
   */
  dag?: boolean;
}

/** Limits the pure `next` needs; resolved from the three config layers. */
export interface Limits {
  flows: Record<string, FlowDefinition>;
  iterations: number;
  /** Optional drain limits for one iteration: new turns, wall clock, USD and subscription calls. */
  iterationTurns?: number;
  iterationWallMs?: number;
  iterationUsd?: number;
  iterationSubscriptionUse?: number;
  /** Optional launch-level bounds: wall clock, USD and subscription calls. */
  launchWallMs?: number;
  usd?: number;
  subscriptionUse?: number;
  /** Wait interval in ms between retries in wait-and-retry infra mode; also sets non-quota tier recovery cooldowns. */
  infraRetryMs?: number;
  /** Total ms a launch may spend waiting out infrastructure outages; absent uses the default. */
  infraWaitMs?: number;
  /** Per-turn wall bound in minutes; caps the alias wall timeout. */
  turnMinutes?: number;
  /** Run-wide tier bounds; override step and alias bounds per tier. */
  timeouts?: PartialTimeouts;
  /** Per-iteration wall bound in minutes; folds into `iterationWallMs`. */
  iterationMinutes?: number;
  /** Stable-window an inbox steer waits before it interrupts a running turn. */
  steerDebounceMs?: number;
  /** Test seam overriding the turn-timeout settle grace in memory; absent uses `TIMEOUT_SETTLE_GRACE_MS`. */
  timeoutSettleGraceMs?: number;
  /** Tech lead re-runs per iteration; exhausted rounds consult the architect. */
  planCheckRounds: number;
  /** PM repair turns of a problematic resume; default 2. */
  resumeRepairTurns?: number;
  /** Amends one parked slug may receive per iteration; default 1. */
  parkAmends?: number;
  /** Minimum free bytes in the temporary directory. */
  minTmpFreeBytes?: number;
}

export type StepActor = "agent" | "script";

/**
 * Why a launch ran again: a technical glitch (a zero-usage, no-output infra
 * stop, or a fallback hop), a bona fide change request (a review `changes`), a
 * QA finding that sent the work back, or a bona fide failure (agent
 * `failed`/`blocked` or no outcome after reminders). A genuine infra stop (a
 * crash, quota, timeout, …) is no glitch and stores no launch kind.
 */
export type LaunchKind = "glitch" | "change-request" | "qa-finding" | "failure";

/**
 * Three-tier turn bounds (FI-103): `responseMs` bounds waiting for the first
 * frame after the prompt, `noProgressMs` bounds silence between frames (a
 * long tool call streams nothing but is not stuck), and `abortMs` bounds the
 * whole turn. At runtime zero disables a tier (config layers refuse zero;
 * an omitted tier inherits the next layer's bound instead).
 */
export interface Timeouts {
  responseMs: number;
  noProgressMs: number;
  abortMs: number;
}

export type PartialTimeouts = Partial<Timeouts>;

/** Merges timeout layers over the defaults, later layers winning per tier. */
export function resolveTimeouts(
  ...layers: (PartialTimeouts | undefined)[]
): Timeouts {
  const resolved = { ...DEFAULT_TIMEOUTS };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.responseMs !== undefined) resolved.responseMs = layer.responseMs;
    if (layer.noProgressMs !== undefined)
      resolved.noProgressMs = layer.noProgressMs;
    if (layer.abortMs !== undefined) resolved.abortMs = layer.abortMs;
  }
  return resolved;
}

/**
 * The one site every turn kind resolves its tier bounds through: flow turns
 * pass their `turnMinutes` cap, boundary turns pass none, so per-turn-kind
 * outcomes are unchanged.
 */
export function resolveTurnTimeouts(
  layers: readonly (PartialTimeouts | undefined)[],
  capMinutes?: number,
): Timeouts {
  const resolved = resolveTimeouts(...layers);
  if (capMinutes !== undefined && Number.isFinite(capMinutes)) {
    resolved.abortMs = Math.min(
      resolved.abortMs,
      Math.round(capMinutes * 60_000),
    );
  }
  return resolved;
}

/** Response within 5m, silence under 20m, the whole turn under 6h. */
export const DEFAULT_TIMEOUTS: Timeouts = {
  responseMs: 5 * 60_000,
  noProgressMs: 20 * 60_000,
  abortMs: 6 * 60 * 60_000,
};
