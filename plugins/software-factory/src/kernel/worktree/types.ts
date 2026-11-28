/** Worktree, merge-attempt and containment shapes. */

import type { SetupResult } from "../../core/checks/setup.js";
import type { StatusEntry } from "../../core/git/status.js";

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
}
