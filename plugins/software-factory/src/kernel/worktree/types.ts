/** Worktree, merge-attempt and containment shapes. */

import type { SetupResult } from "../../core/checks/setup.js";
import type { StatusEntry } from "../../core/git/status.js";
import type { GitBackEnd, TaskTreeContext } from "../types.js";

export type MergeAttempt = { ok: true } | { ok: false; paths: string[] };

/**
 * What merging the goal head into a task branch found: the branch already
 * contains the head, a clean merge moved it, the tree is dirty, or the merge
 * conflicts and stays in flight.
 */
export type BranchSync =
  | { kind: "current"; head: string; commit: string }
  | { kind: "merged"; head: string; commit: string }
  | { kind: "dirty"; head: string; commit: string }
  | { kind: "conflict"; head: string; paths: string[] };

/** What syncing the goal head found in one repo of a task's worktrees. */
export interface RepoBranchSync {
  /** The repo's name: its directory's basename. */
  repo: string;
  repoRoot: string;
  sync: BranchSync;
}

/** One worktree as created or reused: its branch, base and setup outcome. */
export interface WorktreeOutcome {
  path: string;
  branch: string;
  created: boolean;
  startPoint: string;
  setup?: SetupResult;
  error?: string;
  /**
   * Creation merge conflicted and stays in progress (MERGE_HEAD) for the
   * first turn to resolve. `head` is the integration head the merge attempted.
   */
  mergeConflict?: { paths: string[]; head: string };
}

/** One repo's task worktree under the task's combined parent. */
export interface TaskRepoWorktree extends WorktreeOutcome {
  /** The repository that owns this worktree. */
  repoRoot: string;
}

/**
 * A task's worktree per repo of the project, the manifest repo first. The
 * singular fields alias `repos[0]`, so a one-repo project keeps today's shape.
 */
export interface EnsuredWorktree extends WorktreeOutcome {
  /** Every repo's worktree of the task, manifest repo first. */
  repos: readonly TaskRepoWorktree[];
  /** The combined parent holding them: the cwd gates run in once per run. */
  combinedPath: string;
}

/**
 * Branches from the integration head at dispatch time (never at plan time).
 * A task with `base` continues a parked task from its kept branch tip, then
 * merges the integration head into the new branch: tools and fixes merged since
 * the park are present, and review diffs from the integration head so the
 * carried parked commits are in the diff. `startPoint` is that head.
 */
export interface WorktreeCreation {
  startPoint: string;
  conflict?: { paths: string[]; head: string };
}

export interface WorktreeState {
  branch: string;
  head: string;
  /** Unquoted porcelain entries; `-z` keeps unusual paths intact. */
  entries: readonly StatusEntry[];
}

/** One repo's task worktree state; the path names the worktree the turn can write. */
export interface RepoWorktreeState extends WorktreeState {
  repoRoot: string;
  path: string;
}

/** One repo's integration checkout and integration ref at the snapshot. */
export interface RepoCheckoutState {
  repoRoot: string;
  path: string;
  state: WorktreeState;
  integration: string;
}

/** Combined-parent containment ignore configuration in `.factory/repo.yaml`. */
export interface ContainmentConfig {
  /** Glob patterns matched against combined-parent-relative paths. */
  ignore?: string[];
  /** When `false`, drops `DEFAULT_CONTAINMENT_IGNORE` instead of extending it. */
  ignoreDefaults?: boolean;
}

export interface ContainmentOptions {
  /**
   * Task turns check the goal artifacts and read merge records to explain a
   * checkout move. A boundary turn runs in the integration checkout under the
   * merge lock and owns the goal artifacts (the plan, the tasks, the digest),
   * so it skips both the artifact state and the merge-record lookup; the
   * checkout identity checks still run.
   */
  mode?: "task" | "boundary";
}

/** True when a head move is the store's landing or a merge already on file. */
export type MoveExplained = (commit: string) => Promise<boolean>;

export interface ContainmentSnapshot {
  branch: string;
  /** Wall-clock start; stamps the snapshot for concurrent kernel writes. */
  at: string;
  /**
   * Every goal artifact except the operator's mailbox channels: path -> hash.
   * Empty in boundary mode, which skips the artifact state.
   */
  artifacts: ReadonlyMap<string, string>;
  /** The integration branch ref; the merge queue advances it after a merge record. */
  integration: string;
  /** The main checkout: the operator owns it, so a change is an incident, not a breach. */
  root: WorktreeState;
  /** The integration checkout; the merge queue moves its HEAD legitimately. */
  checkout: WorktreeState;
  /** Every repo's task worktree, the turn's own first; absent on pre-repo-set snapshots. */
  worktrees?: readonly RepoWorktreeState[];
  /** Every repo's main checkout, manifest repo first. */
  roots?: readonly RepoWorktreeState[];
  /** Every repo's existing integration checkout and ref, manifest repo first. */
  checkouts?: readonly RepoCheckoutState[];
  /** The combined parent outside its repo worktrees, when the project has several. */
  combined?: { path: string; outside: ReadonlyMap<string, string> };
}

/** The backend owning a project's task trees plus the context its methods read. */
export interface TaskTreeSeam {
  backend: GitBackEnd;
  ctx: TaskTreeContext;
}
