/** Repository, run and fallback configuration shapes. */

import type { FindingSeverity } from "../../core/checks/findings.js";
import type { LeaseResourceMinimum } from "../../core/lease-store-types.js";
import type { Finding } from "../findings-types.js";
import type { Repo } from "../../core/git/repo.js";
import type { SandboxCommand } from "../../core/os/index.js";
import type { SemaphoreDeclaration } from "../../core/semaphores-types.js";
import type { Harness } from "../../harness/types.js";
import type { PriceSource } from "../openrouter.js";
import type { PromptLibrary } from "../prompts.js";
import type { PoolReset } from "../quota-pools.js";
import type { DrainController } from "../signals.js";
import type {
  ArchitectureConfig,
  BoundaryStep,
  FlowDefinition,
  HierarchyConfig,
  IngestionStepConfig,
  Limits,
  PmConfig,
  PartialTimeouts,
  TurnSpec,
} from "./flow.js";
import type { HarnessConfig } from "./harness.js";
import type { StallDecision } from "./outcome.js";
import type { ArtifactStore } from "./stores.js";
import type { StoredCauseKind } from "./state.js";
import type { TaskTypeDefinition, TaskTypeGroup } from "./tasks.js";
import type { InfraHandlingState } from "../infra-types.js";
import type { SessionStoreConfig } from "../sessions-types.js";
import type { DashboardConfig, ReportsConfig } from "./services.js";
import type { SessionPolicies } from "../session-types.js";

export type {
  InfraHandlingState,
  InfraIncidentApplication,
  InfraIncidentSource,
} from "../infra-types.js";

/** A repo-declared regex over a gate log for a tool that emits no report. */
interface GateRegex {
  pattern: string;
  tool?: string;
  rule?: string;
  severity?: FindingSeverity;
}

/** How a launch treats the slow gate tier: skip it, steer toward it, or give it its own agent. */
export type SlowFastMode = "off" | "steer" | "separate";

/** One repo gate command and the shared resources it needs to itself. */
export interface GateConfig {
  id: string;
  command: string;
  /** Semaphores held for this gate's command; absent holds none. */
  semaphores?: string[];
  /** Minimum free machine resources this gate's lease reserves. */
  minimum?: LeaseResourceMinimum;
  /** Longest wait for this gate's lease in seconds; a longer one is an infrastructure fault. */
  waitSec?: number;
  /**
   * Environment variables mapped to directories. A relative value is created
   * under the worktree and exported absolute, so two worktrees get two dirs; an
   * absolute value passes to the command as written.
   */
  env?: Record<string, string>;
  /**
   * Report paths the command writes before it exits, or the log regexes and
   * noise patterns that normalise its findings when it writes no report.
   * `junit` is converted to CTRF with `junit-to-ctrf`; `ctrf` and `sarif` are
   * read natively.
   */
  format?: {
    junit?: string;
    ctrf?: string;
    sarif?: string;
    regex?: GateRegex[];
    noise?: string[];
  };
  /** Wall in seconds; absent/invalid falls back to `GATE_TIMEOUT_SEC` (never disables). */
  timeoutSec?: number;
  /** Windows-only override for `timeoutSec`; absent/invalid falls back to `timeoutSec`. */
  windowsTimeoutSec?: number;
  /** A red from this gate is recorded and shown, never blocking. Absent or false gates the tree. */
  advisory?: boolean;
  /** Absent is `fast`; a `slow` gate never runs on task checks, merge checks or baseline. */
  tier?: "fast" | "slow";
  /** One line naming what this gate checks, for the slow-tier overlay prompt. */
  describe?: string;
}

/**
 * How the kernel stores one goal's artifacts. The backend is selected by name,
 * never by where a path happens to point.
 *
 * - `folder`: a plain directory, gitignored when it lives inside the repo.
 * - `same-repo`: a directory inside the repo, committed after every kernel
 *   write and replayed onto the goal branch, so orchestration artifacts are
 *   never left unmerged on a task branch.
 * - `git-repo`: a separate git repository, committed and pushed after every
 *   write.
 */
export type ArtifactBackend = "folder" | "same-repo" | "git-repo";

export interface ArtifactBackendConfig {
  backend: ArtifactBackend;
  /**
   * Store location, repo-relative or absolute. Defaults to `artifactRoot` for
   * single-repo `folder`/`same-repo` and to `<worktreeRoot>/artifacts` for
   * `git-repo` and multi-repo `folder`.
   */
  root?: string;
  /**
   * `git-repo` only: the separate repository to clone and push. A local path is
   * resolved against the main repository; anything with a scheme is passed
   * through unchanged.
   */
  remote?: string;
}

/** A backend resolved against one repository and goal. */
export interface ArtifactLocation {
  backend: ArtifactBackend;
  /** Absolute directory holding every goal's artifacts. */
  root: string;
  /** `git-repo` only: the resolved remote, when one is configured. */
  remote?: string;
}

/** One cause's default park route: the action this repo's history points to and
 * the evidence that overrides it. */
export interface ParkRouteConfig {
  action: StallDecision;
  reason: string;
  exception: string;
}

/** The routes a repo declares, keyed by the stored cause vocabulary, including legacy kinds. */
export type ParkRoutes = Partial<Record<StoredCauseKind, ParkRouteConfig>>;

/** The project layout: `git` is this repo alone; an object names a registered backend and its layout file. */
export interface GitBackEndConfig {
  name: string;
  layout: string;
}

export interface RepoConfig {
  baseBranch: string;
  /** The project layout; absent or `git` is the one-repo project. */
  gitBackEnd?: "git" | GitBackEndConfig;
  /** Goal directories live at <repo>/<artifactRoot>/<goal> unless a backend names another root. */
  artifactRoot: string;
  /** How artifacts are stored; absent reads as the plain folder backend. */
  artifacts?: ArtifactBackendConfig;
  identity?: { name: string; email: string };
  setup: string[];
  /** Commands run when a dev turn raises a goal-branch CI/CD concern. */
  devPipeline?: string[];
  gates: GateConfig[];
  /** Named semaphores this layer declares; names are global across layers. */
  semaphores?: SemaphoreDeclaration[];
  /** Absent reads as required; false is the explicit no-gate opt-out. */
  requireGates?: boolean;
  /** Runs fast gates on the cut tree before the first turn; absent reads as off. */
  gateBaseline?: boolean;
  /** Repo-relative rule file replacing the factory default coding rules; absent uses the factory default. */
  codingRules?: string;
  /**
   * Per-cause default for the PM's park decision: what this repo's history says
   * a cause usually deserves, and the evidence that overrides it. A cause the
   * repo names no route for is the architect's (`leave`).
   */
  parkRoutes?: ParkRoutes;
  /**
   * Template for landing squash commit messages; absent keeps `factory: merge <slug>`.
   * Supports `{{taskSlug}}`, `{{taskShortDescription}}`,
   * `{{shortAgenticDescriptionOfChanges}}`, `{{relatedIntentSlugs}}`, and `\n` escapes.
   */
  commitMessageTemplate?: string;
}

/**
 * The score of events since the tech lead's last look, and the threshold that
 * calls him. Each field but `at` is the weight of one such event.
 */
export interface ExecutionReviewConfig {
  /** Score at which the review is due; 0 switches the score off. */
  at: number;
  /** A task flow that merged or finished. */
  ended: number;
  /** A task flow that parked or ended without landing. */
  parked: number;
  /** An upscope or a concern passed to the tech lead. */
  raised: number;
  /** A milestone whose last open task ended. */
  milestone: number;
  /** A PM turn that derived tasks from a new plan. */
  derived: number;
}

export interface ProcessConfig {
  flows: Record<string, FlowDefinition>;
  /**
   * Task type name -> what a task file naming it runs. The type owns the
   * flow, kind and output schema; a task file names only the type.
   */
  taskTypes: Record<string, TaskTypeDefinition>;
  /** Group name -> when to issue its types, in render order; every type names one. */
  taskTypeGroups?: Record<string, TaskTypeGroup>;
  /** Named semaphores this layer declares: flow-step and agent limits. */
  semaphores?: SemaphoreDeclaration[];
  /** Step ids whose launch folders and prompts may name the kernel records root; others get it withheld. */
  recordsGrant?: string[];
  freshSessionWhen?: SessionPolicies;
  /** Each kernel boundary step's prompt and alias; pre-flight requires these aliases. */
  boundary: Record<BoundaryStep, TurnSpec>;
  /** The goal-start step sequence: the branch first, the classifier, then extra steps. */
  ingestion?: IngestionStepConfig[];
  /** The plan review flow that completes before the PM derives tasks. */
  architecture: ArchitectureConfig;
  /** The PM stage's step list: the derive ladder and any turns around it. */
  pm?: PmConfig;
  /** Hierarchy depth and the epic architect's prompt; absent reads as depth 2. */
  hierarchy?: HierarchyConfig;
  /** Repair template a step renders when it names none; defaults to `delivery-repair`. */
  repairPrompt?: string;
  /** Outcome reminders after the first attempt; a task file's `repairTurns` overrides it for that task's turns only. */
  reminders: number;
  /** Task files past which the architect prompt suggests a saga; absent renders no reminder. */
  sagaTaskCount?: number;
  /** When the tech lead reviews the execution; absent or `at: 0` never calls him by score. */
  executionReview?: ExecutionReviewConfig;
  /** Wasted turns of one cause across iterations at or above which the pack proposes a spike; defaults to 2. */
  wasteSpikeThreshold?: number;
  calibration?: string;
  /** Project-type prompt fragment selector (e.g. `software`), rendered into the architect body; absent renders the domain-neutral base. */
  projectType?: string;
  /** Process-layer prompt overlay dir; relative paths resolve from the repo root. */
  promptsDir?: string;
  presets?: Record<string, { calibration?: string }>;
}

/** One fallback tier: another alias's whole ladder, or a model with its own effort (never inherited). */
type FallbackConfig = FallbackAliasConfig | FallbackModelConfig;

/** A fallback that reuses another alias's ladder, primary first. */
interface FallbackAliasConfig {
  /** Run-config alias whose primary and fallback tiers this entry contributes. */
  alias: string;
}

/** A fallback that names a model on the alias's harness or another, with its own effort. */
export interface FallbackModelConfig {
  /** Harness id; defaults to the alias's harness. */
  harness?: string;
  model: string;
  /** Effort level; absent means the harness default. */
  effort?: string;
  /**
   * Quota pool this tier draws on; defaults to the alias's subscription only
   * when the tier keeps the primary's harness and model.
   */
  subscription?: string;
  /**
   * Draws on the alias's subscription although the tier changes the primary's
   * harness or model. Without it such a tier is keyed `harness+model`.
   */
  sharesPool?: true;
}

export interface AliasConfig {
  harness: string;
  model: string;
  effort?: string;
  /** Quota pool this alias draws on; every named subscription bounds turns through an implicit max-1 semaphore unless declared. */
  subscription?: string;
  fallbacks?: FallbackConfig[];
  /** Alias the PM ladder climbs to after a tier fails; absent ends the ladder. */
  escalateTo?: string;
  /** Alias-level tier bounds; override the step's per tier. */
  timeouts?: PartialTimeouts;
}

/** An alias entry that reuses another alias's whole definition. */
export interface AliasRef {
  /** Run-config alias whose whole definition this entry reuses. */
  alias: string;
}

/** One config-level leg of an alias ladder. */
export interface AliasTier {
  /** The alias whose ladder named this leg; a fallback alias keeps its own name. */
  alias: string;
  harness: string;
  model: string;
  effort?: string;
  subscription?: string;
}

export interface RunConfig {
  aliases: Record<string, AliasConfig>;
  /** One process-level wrapper for every child this launch starts; args precede the command after `--`. */
  sandbox?: SandboxCommand;
  /** Harness id -> adapter binding, binary override or opaque options. */
  harnesses?: Record<string, HarnessConfig>;
  /** Named semaphores this layer declares: overall, harness and subscription limits. */
  semaphores?: SemaphoreDeclaration[];
  /** Harness model id -> OpenRouter model id, for ids matching cannot resolve. */
  priceIds?: Record<string, string>;
  limits: {
    /** Semaphore every dispatch-admitted task turn holds; absent adds none. */
    overallSemaphore?: string;
    /** Semaphore every script-only turn holds; absent uses implicit `script`. */
    scriptSemaphore?: string;
    iterations: number;
    /** Tech lead re-runs per iteration; exhausted rounds consult the architect. */
    planCheckRounds: number;
    /** Amends one parked slug may receive per iteration; absent uses the default. */
    parkAmends?: number;
    turns?: number;
    wallMinutes?: number;
    /** Optional launch USD bound across iterations. */
    usd?: number;
    /** Optional USD brake: crossing it drains the iteration. */
    iterationUsd?: number;
    /** Optional launch bound on subscription-backed agent calls. */
    subscriptionUse?: number;
    /** Optional per-iteration bound on subscription-backed agent calls; crossing it drains the iteration. */
    iterationSubscriptionUse?: number;
    /** Per-turn wall bound in minutes; caps the alias wall timeout. */
    turnMinutes?: number;
    /** Run-wide tier bounds; override step and alias bounds per tier. */
    timeouts?: PartialTimeouts;
    /** Per-iteration wall bound in minutes; folds into `iterationWallMs`. */
    iterationMinutes?: number;
    /** Seconds between retries in wait-and-retry infra mode; also sets non-quota tier recovery cooldowns. */
    infraRetrySeconds?: number;
    /** Total seconds one launch may spend waiting out infrastructure outages; absent uses the default. */
    infraWaitSeconds?: number;
    /** Stable-window an inbox steer waits before it interrupts a running turn, in seconds. */
    steerDebounceSeconds?: number;
    /** Minimum free bytes in the temporary directory. */
    minTmpFreeBytes?: number;
  };
  sessions: SessionStoreConfig;
  /**
   * Kernel records root; empty resolves to `<worktreeRoot>/.records`, and a
   * configured root gets the repository id appended.
   */
  records: { dir: string };
  /**
   * Quota-pool cooldown: a quota stop's stated reset sets the pool's skip
   * window, capped by `maxResetMinutes` when set; without a stated reset the
   * window is the pool's `perSubscription` entry, else `resetMinutes` (default
   * 300) from the stop.
   */
  quota?: {
    resetMinutes: number;
    maxResetMinutes?: number;
    /** Pool key (subscription, or harness+model) -> its own retry interval. */
    perSubscription?: Record<string, number>;
  };
  worktreeRoot?: string;
  /** Enable artifact LSP where the harness supports it. */
  lsp?: boolean;
  preset?: string;
  /** Run-layer prompt overlay dir; relative paths resolve from the repo root. */
  promptsDir?: string;
  /** Directional harness edges across which a session may be resumed. */
  portability?: { from: string; to: string }[];
  /** Launch infra mode: stop immediately or wait and retry (default). */
  onInfra?: "stop" | "wait-and-retry";
  /** Optional stop-file path override; defaults to `<goalDir>/STOP`. */
  stopFile?: string;
  /**
   * Slow/fast gate mode per launch: one mode is fixed, a list rotates so each
   * launch takes the entry after the last recorded one. Absent reads as `off`.
   */
  slowFastGate?: {
    mode: SlowFastMode | SlowFastMode[];
    slow?: { prompt?: string };
    /** Iterations a tester concern may hold non-fix work in `separate`; absent reads as 3. */
    maxSeparateIterations?: number;
  };
  /** Optional dashboard server settings; absent binds loopback on ports 4340-4399. */
  dashboard?: DashboardConfig;
  /** Periodic reports; absent writes the mechanical report only, on the default schedule. */
  reports?: ReportsConfig;
}

/** Whether the factory launches from a git checkout (`repo`) or a workspace folder (`workspace`). */
export type LaunchTargetKind = "repo" | "workspace";

/**
 * The resolved launch root and its `.factory` config directory. Everything
 * reading `<root>/.factory` goes through this target rather than assuming the
 * primary repo holds it.
 */
export interface LaunchTarget {
  kind: LaunchTargetKind;
  /** Repository checkout root in `repo` kind, or workspace directory in `workspace` kind. */
  root: string;
  /** Directory holding `repo.yaml`, `process.yaml`, `run.yaml` (and layout in workspace kind). */
  configDir: string;
}

/** Absolute paths of the three layers, for findings that must name the file. */
export interface ConfigFiles {
  repo: string;
  processDefault: string;
  processOverride: string;
  run: string;
  /** Harness profile directories, lowest layer first. */
  harnessProfiles: string[];
}

/** Per-layer content hashes, snapshot at load for per-turn reload. */
export interface ConfigHashes {
  repo: string;
  process: string;
  run: string;
}

export interface ConfigBundle {
  repo: RepoConfig;
  process: ProcessConfig;
  run: RunConfig;
  files?: ConfigFiles;
  /** Snapshot of per-layer content hashes at load, for per-turn reload. */
  hashes?: ConfigHashes;
  /** Non-fatal warnings collected while loading the configuration layers. */
  configWarnings?: Finding[];
}

/**
 * The repository and its run-config roots, before a goal name adds the goal's
 * own directories. Validation reads this without naming a goal.
 */
export interface GoalRoots {
  repoRoot: string;
  worktreeRoot: string;
  sessionsDir: string;
  /** Kernel record root, outside the repository and the agents' artifact tree. */
  recordsRoot: string;
}

export interface GoalPaths extends GoalRoots {
  goalDir: string;
  /** Kernel record directory: <recordsRoot>/<goal>, never under goalDir. */
  recordsDir: string;
  goalCheckout: string;
  integrationBranch: string;
  /** The resolved artifact backend and the root holding every goal. */
  artifacts: ArtifactLocation;
}

/** Everything a boundary or flow step needs; built once by the launch. */
export interface KernelRuntime {
  /** Resolved launch target (`repo` or `workspace`); absent only on synthetic test runtimes. */
  target?: LaunchTarget;
  paths: GoalPaths;
  configs: ConfigBundle;
  /** The manifest repo: its goal paths are `paths`, and it is `repos[0]` and `repoPaths[0]`. */
  repo: Repo;
  /** Every repo the manifest names, the manifest repo first. */
  repos: readonly Repo[];
  /** Each repo's goal paths, aligned with `repos`; `repoPaths[0]` is `paths`. */
  repoPaths: readonly GoalPaths[];
  store: ArtifactStore;
  harnesses: ReadonlyMap<string, Harness>;
  prompts: PromptLibrary;
  limits: Limits;
  /**
   * Quota pool keys (subscription, or harness+model when none) latched by a
   * quota stop, with the epoch ms they may serve again and a probe in flight.
   * Loaded from the machine's session store at launch, so a relaunch or another
   * goal skips the pool before a stored reset and probes a due one once.
   */
  exhaustedPools: Map<string, PoolReset>;
  /**
   * Tier keys (`harness\0model\0effort`) latched by a non-quota infra failure
   * during this launch, with the epoch ms they may serve again and a probe in
   * flight. A due latch admits one probe: a served probe clears it for every
   * alias sharing the leg, while a failed probe re-cools it. Per-launch only
   * (never written to disk): later turns start on the fallback, while a resumed
   * round still keeps the harness that owns its session.
   */
  failedTiers?: Map<string, PoolReset>;
  /**
   * Persisted goal-scoped infra decisions: spent incidents, advisory gates and
   * blocked task types; absent before a handling state exists.
   */
  infraHandling?: InfraHandlingState;
  /** Price cache and fetcher; undefined means the shared cache plus network. */
  priceSource?: PriceSource;
  /** Resolved stop-file path; absent defaults to `<goalDir>/STOP`. */
  stopFile?: string;
  /** The slow/fast mode this launch resolved; absent reads as `off`. */
  slowFastMode?: SlowFastMode;
  /** Launch-bound clock; defaults to Date.now. */
  now?: () => number;
  /** Infra wait-and-retry sleep seam; absent sleeps on real timers. */
  sleep?: (ms: number) => Promise<void>;
  /** Drain source interrupting step-level infra waits; absent never interrupts. */
  signals?: DrainController;
  /** Launch start bounding step-level infra waits. */
  launchStartedAt?: number;
}
