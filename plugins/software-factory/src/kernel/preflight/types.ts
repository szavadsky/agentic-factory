/** The preflight input and result. */

import type { z } from "zod";
import type { Harness } from "../../harness/types.js";
import type { BaselineResult } from "../baseline.js";
import type { Finding } from "../findings.js";
import type { PreflightWarning } from "../preflight-aliases.js";
import type {
  ArtifactStore,
  ConfigBundle,
  ConfigFiles,
  GoalPaths,
  GoalRoots,
  LaunchTarget,
  LaunchTargetKind,
  SlowFastMode,
} from "../types.js";
import type { TaskWorktreeHeal } from "../worktree/types.js";
import type { pinGateSchema } from "./pin.js";

/** One pin's gate result, read back from its `gate.yaml`. */
export type PinGate = z.infer<typeof pinGateSchema>;

/** What a launch says about its own pin; `refuses` stops it, otherwise it warns. */
export interface PinFinding {
  refuses: boolean;
  message: string;
}

/** The selected launch shape reported by preflight. */
export interface LaunchShape {
  kind: LaunchTargetKind;
  backend: string;
  root: string;
  primary: string;
}

export interface PreflightInput {
  configs: ConfigBundle;
  paths: GoalPaths;
  /** Resolved launch target (`repo` or `workspace`); omitted defaults to `repo` at `paths.repoRoot`. */
  target?: LaunchTarget;
  /** Every repo's goal paths; omitted means the one repo at `paths`. */
  repoPaths?: readonly GoalPaths[];
  store: ArtifactStore;
  harnesses: ReadonlyMap<string, Harness>;
  /** Resolved harness executables; omitted skips the binary check. */
  binaries?: Record<string, string | undefined>;
  /** This launch's resolved slow/fast mode; omitted resolves from run config. */
  slowFastMode?: SlowFastMode;
  /** Ends the background base gates, queued or running, on an operator abort. */
  signal?: AbortSignal;
  /** Tests may skip the scratch-worktree gate run. */
  baseGates?: boolean;
}

export interface PreflightResult {
  /**
   * The manifest repo's base run; the first entry of `bases`. The base run
   * starts in the background and never blocks preflight; await this promise
   * for the settled result (recorded/logged exactly as before on settle).
   */
  base?: Promise<BaselineResult | undefined>;
  /**
   * One base run per repo, manifest repo first; absent for a one-repo project.
   * The base runs start in the background and never block preflight; await
   * this promise for the settled result (recorded/logged exactly as before
   * on settle).
   */
  bases?: Promise<BaselineResult[]>;
  /** Probe failures that do not refuse the launch; the chain stays as configured. */
  warnings: PreflightWarning[];
  /** Non-blocking lint findings: unknown keys, dead optional legs, uncertain probes. */
  findingWarnings?: Finding[];
  /** The launch shape preflight resolved and reported. */
  launchShape?: LaunchShape;
  /** Task worktrees found detached at their branch tip and reattached before dispatch. */
  healed?: TaskWorktreeHeal[];
  /** Prompt-contract findings: each warns, none refuses the launch. */
  promptFindings?: Finding[];
}

/** Findings and healed worktrees from a task-worktree preflight check. */
export interface TaskWorktreePreflight {
  findings: Finding[];
  healed: TaskWorktreeHeal[];
}

/**
 * What the checks that read no model may look at. An omitted input skips the
 * checks that need it: `validate` has no goal store and judges a scratch file
 * without a repository, so it passes neither.
 */
export interface NonModelInput {
  configs: ConfigBundle;
  files: ConfigFiles;
  /** Effective prompt layers are checked when target is supplied. */
  target?: LaunchTarget;
  /** Goal directory for launch prompt defaults when prompt layers are checked. */
  goalDir?: string;
  /** This launch's resolved slow/fast mode; omitted resolves from run config. */
  slowFastMode?: SlowFastMode;
  /**
   * Harnesses a launch must find an executable for, mapped to the resolved
   * executable. The map's keys are the check's harness list: both callers name
   * only the harnesses a launch registers (entries with an acpx binding).
   */
  binaries?: Record<string, string | undefined>;
  /**
   * The harness ids the caller knows a launch registers. `validate` names the
   * entries with an acpx binding; omitted skips the registration and
   * portability checks.
   */
  harnesses?: ReadonlySet<string>;
  /** The repository roots; omitted skips the root checks. */
  roots?: GoalRoots;
  /** Every repo's roots; each is checked like `roots`, for a manifest project. */
  repoRoots?: readonly GoalRoots[];
  /** The goal's artifact store; omitted skips the task-file checks. */
  store?: ArtifactStore;
  /** Flows named by live task files; omitted derives them from the store when supplied. */
  taskFlows?: ReadonlySet<string>;
}

export interface NonModelResult {
  findings: Finding[];
  /** Harnesses whose executable could not be found. */
  unavailable: Set<string>;
}

/** What the leg probe reads: configs, harnesses and optional executable surface. */
export interface LegProbeInput {
  configs: ConfigBundle;
  files: ConfigFiles;
  harnesses: ReadonlyMap<string, Harness>;
  /**
   * Resolved harness executables; omitted skips the binary check, as an
   * injected harness has no executable surface.
   */
  binaries?: Record<string, string | undefined>;
  /** Harnesses whose executable could not be found, already known by the caller. */
  unavailable?: ReadonlySet<string>;
  /** This launch's resolved slow/fast mode; omitted resolves from run config. */
  slowFastMode?: SlowFastMode;
  /** Flows named by live task files; omitted counts none. */
  taskFlows?: ReadonlySet<string>;
}

export interface LegProbeResult {
  findings: Finding[];
  /** Auth probe failures, one per leg; none refuses the launch. */
  warnings: PreflightWarning[];
}

/** Where a process-config alias reference lives. */
export type AliasReferenceKind =
  | "boundary"
  | "architecture-reviewer"
  | "architecture-flow-step"
  | "pm-step"
  | "flow-step"
  | "flow-step-alternates"
  | "flow-step-escalation"
  | "flow-step-follow-up"
  | "flow-settler"
  | "ingestion-step";

/** One alias reference in the merged process config, with the site naming it. */
export interface AliasReference {
  /**
   * The resolved run-config alias: a step's role when the run config defines
   * it, else its declared default alias. Undefined when a role has neither a
   * run entry nor a declared default, or a step names neither.
   */
  alias: string | undefined;
  /** The role on a step-shaped entry, when it declares one. */
  role?: string;
  /** Human label of the step, flow or field that references the alias. */
  ref: string;
  kind: AliasReferenceKind;
  /** The task flow owning a flow reference. */
  flow?: string;
  /** The boundary entry owning a boundary reference. */
  boundaryStep?: string;
}

/** The active flow's static references, before model probes. */
export interface EffectiveFlow {
  /** Refs needed by the active flow. */
  needed: Map<string, string>;
  /** The alias refs active for this launch's slow/fast mode. */
  activeRefs: Set<string>;
}

/** A prompt reference required by the active flow and its active status. */
export interface RequiredPrompt {
  ref: string;
  active: boolean;
}

/** Static harness legs available to a launch alias, and why any legs are dead. */
export interface AliasStaticLegs {
  /** Harnesses reachable through the alias's static legs. */
  harnesses: string[];
  /** Why each statically dead leg was excluded, keyed by leg. */
  deadReasons: string[];
}

/** Findings and blocked/dead legs from static role checks. */
export interface StaticRoleResult {
  /** Non-blocking lint findings from static role checks. */
  findings: Finding[];
  /** Harnesses blocked by static role configuration. */
  blockedHarnesses: Set<string>;
  /** Statically dead legs. */
  staticDead: Set<string>;
}
