/** Worktree, merge-attempt and containment shapes. */

import type { SetupResult } from "../../core/checks/setup.js";
import type { Repo } from "../../core/git/repo.js";
import type { StatusEntry } from "../../core/git/status.js";
import type { BaseFallback } from "../record-types.js";
import type {
  CauseKind,
  GitBackEnd,
  GoalPaths,
  KernelRuntime,
  State,
  StepRecord,
  TaskTreeContext,
} from "../types.js";

/** What a worktree checks out: a branch (cut when missing) or a detached commit. */
export type WorktreeTarget =
  { branch: string; startPoint?: string } | { detach: string };

export interface AddWorktreeOptions {
  /** `git worktree add -q`: suppress the progress line. */
  quiet?: boolean;
  /** Return a failed add instead of throwing. */
  allowFail?: boolean;
  env?: Record<string, string | undefined>;
}

export type MergeAttempt = { ok: true } | { ok: false; paths: string[] };

/** Optional per-call controls for `syncBranch`. */
export interface SyncBranchOptions {
  /** Operator-accepted dropped sync changes, keyed by merge commit SHA -> path set. */
  acceptedDrops?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * What merging the goal head into a task branch found: the branch already
 * contains the head, a clean merge moved it, the merge conflicts and stays
 * in flight, the resolution merge that brought the head in dropped a goal
 * change, flagged with the dropped paths, or a broken worktree refused the
 * merge, with `detail` naming the paths and cause.
 */
export type BranchSync =
  | { kind: "current"; head: string; commit: string }
  | { kind: "merged"; head: string; commit: string }
  | { kind: "conflict"; head: string; paths: string[] }
  | {
      kind: "dropped";
      head: string;
      commit: string;
      paths: string[];
      /**
       * Why the evidence was incomplete. Set only when the preservation
       * check stopped unresolved, in which case `paths` is empty; a dropped
       * sync with `paths` names the lost goal changes.
       */
      detail?: string;
    }
  /**
   * A broken worktree refused the merge: `detail` names the paths and the
   * cause, so the refusal can be reported without attempting the merge.
   */
  | { kind: "refused"; head: string; detail: string };

/** What syncing the goal head found in one repo of a task's worktrees. */
export interface RepoBranchSync {
  /** The repo's name: its directory's basename. */
  repo: string;
  repoRoot: string;
  sync: BranchSync;
}

/**
 * A task worktree found detached and healed by reattaching its task branch
 * at the commit it was already on, so the turn resumes on its own branch
 * without losing the detached HEAD's commits. `priorState` is the worktree
 * state captured before the reattach, e.g. `detached at <commit>`.
 */
export interface TaskWorktreeHeal {
  slug: string;
  repoRoot: string;
  path: string;
  branch: string;
  commit: string;
  priorState: string;
}

/**
 * What healing a task worktree found: the worktree is absent, it is already
 * on its task branch, it was detached and healed by reattaching that branch,
 * it is on a foreign branch (another branch entirely), or it is detached in
 * a way that cannot be healed.
 */
export type HealOutcome =
  | { kind: "absent" }
  | { kind: "already" }
  | { kind: "healed"; heal: TaskWorktreeHeal }
  | { kind: "foreign"; branch: string }
  | {
      kind: "unhealable";
      slug: string;
      path: string;
      state: string;
      reason: string;
    };

/** A repo whose task start was resolved to its task file and goal paths. */
export interface ResolvedRepoStart {
  paths: GoalPaths;
  slug: string;
  repo: Repo;
  branch: string;
  startSha: string;
  startPoint: string;
  mergeGoal: boolean;
  baseFallback?: Omit<BaseFallback, "repoRoot">;
}

/** A repo whose task start could not be resolved, with the reason why. */
export interface UnresolvedRepoStart {
  paths: GoalPaths;
  slug: string;
  branch: string;
  branchPoint: string;
  error: string;
}

/** One worktree as created or reused: its branch, base and setup outcome. */
interface WorktreeOutcome {
  path: string;
  branch: string;
  created: boolean;
  startPoint: string;
  setup?: SetupResult;
  error?: string;
  /**
   * Set when a reused worktree was found detached and its branch was
   * reattached at its current commit: this healed detached reattach is how
   * the turn resumes on-branch without losing the detached commits.
   */
  healed?: TaskWorktreeHeal;
  /**
   * Kind of the cause behind `error` when the failure was a containment
   * refusal; this containment refusal provenance distinguishes that refusal
   * from an ordinary worktree or setup failure.
   */
  errorCauseKind?: CauseKind;
  /**
   * Creation merge conflicted and stays in progress (MERGE_HEAD) for the
   * first turn to resolve. `head` is the integration head the merge attempted.
   */
  mergeConflict?: { paths: string[]; head: string };
  /**
   * The base branch's fallback metadata; `entry.repoRoot` names the repo.
   */
  baseFallback?: Omit<BaseFallback, "repoRoot">;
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

/**
 * What a containment check found. `signals` are file writes or branch switches
 * recorded as incidents or boundary breaches; `moves` are unexplained ref or
 * HEAD moves, noted once and never charged.
 */
export interface SurfaceChanges {
  signals: string[];
  moves: string[];
}

export interface ContainmentOptions {
  /**
   * Task turns (default) park only on task branch identity and combined-parent
   * writes; unexplained shared-surface file writes become `outside-change`
   * incidents charged to the turn, and unexplained ref moves are noted once and
   * never charged. Boundary turns fail only on integration-checkout file writes
   * or branch switches; ref moves are noted once, never a `boundary-write`.
   */
  mode?: "task" | "boundary";
}

/** True when a head move is the store's landing or a merge already on file. */
export type MoveExplained = (commit: string) => Promise<boolean>;

export interface ContainmentSnapshot {
  branch: string;
  /** Wall-clock start; stamps the snapshot for concurrent kernel writes. */
  at: string;
  /** The integration branch ref; the merge queue advances it after a merge record. */
  integration: string;
  /**
   * The main checkout: the operator owns it. Ref moves are noted once, file
   * writes are incidents, and the whole check is skipped when a sandbox is
   * configured.
   */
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

/** Runtime surface the sweep and reclaim modules share. */
export type SweepRuntime = Pick<
  KernelRuntime,
  "paths" | "configs" | "repo" | "repos" | "repoPaths" | "store"
> &
  Partial<Pick<KernelRuntime, "target">>;

/** State slice the sweep reads: the tasks, the goal and the step records. */
export type SweepState = Pick<State, "tasks" | "goal"> & {
  records: readonly StepRecord[];
};

/** Runtime surface the goal-cleanup modules share. */
export type CleanupRuntime = Pick<
  KernelRuntime,
  "paths" | "configs" | "repo" | "repos" | "repoPaths"
>;

/** A worktree left in place after cleanup, with the reason shown to the operator. */
export interface KeptWorktree {
  path: string;
  reason: string;
}

/** What landed-goal cleanup removed and what it kept. */
export interface LandedGoalCleanup {
  removed: string[];
  kept: KeptWorktree[];
}
