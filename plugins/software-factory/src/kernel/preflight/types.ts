/** The preflight input and result. */

import type { z } from "zod";
import type { Harness } from "../../harness/types.js";
import type { BaselineResult } from "../baseline.js";
import type { Finding } from "../findings.js";
import type { ModelCatalog, PreflightWarning } from "../preflight-aliases.js";
import type {
  ArtifactStore,
  ConfigBundle,
  ConfigFiles,
  GoalPaths,
  GoalRoots,
  LaunchTarget,
  LaunchTargetKind,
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
  catalog?: ModelCatalog;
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
  /**
   * Harnesses a launch must find an executable for, mapped to the resolved
   * executable. The map's keys are the check's harness list: both callers name
   * only the harnesses a launch registers (omp plus declared acpx adapters).
   */
  binaries?: Record<string, string | undefined>;
  /**
   * The harness ids the caller knows a launch registers. `validate` names omp
   * plus the acpx adapters its run config declares; omitted skips the
   * registration and portability checks.
   */
  harnesses?: ReadonlySet<string>;
  /** The repository roots; omitted skips the root checks. */
  roots?: GoalRoots;
  /** Every repo's roots; each is checked like `roots`, for a manifest project. */
  repoRoots?: readonly GoalRoots[];
  /** The goal's artifact store; omitted skips the task-file checks. */
  store?: ArtifactStore;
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
  catalog?: ModelCatalog;
  /**
   * Resolved harness executables; omitted skips the binary check, as an
   * injected harness has no executable surface.
   */
  binaries?: Record<string, string | undefined>;
  /** Harnesses whose executable could not be found, already known by the caller. */
  unavailable?: ReadonlySet<string>;
}

export interface LegProbeResult {
  findings: Finding[];
  /** Auth probe failures, one per leg; none refuses the launch. */
  warnings: PreflightWarning[];
}
