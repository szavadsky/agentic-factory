/** Merge and kept-land result shapes. */

import type { CheckResult } from "../../core/checks/types.js";
import type { Cause, GoalPaths, RefMovePlan, StepRecord } from "../types.js";

export interface MergeSquash {
  paths: GoalPaths;
  scratch: string;
  head: string;
  commit: string;
}

export interface MergePlan {
  squashes: MergeSquash[];
  /** Every repo's scratch by repo root; changed repos at their squash commits. */
  scratches: ReadonlyMap<string, string>;
  /** The merge-scratch slot this plan prepares in; the holder releases it after publication or failure. */
  scratchSlot: number;
  gateCwd: string;
  refMoves: RefMovePlan[];
  commit: string;
}

/** Refs moved back by a rollback and refs a concurrent move left unrecognized. */
export interface RollbackResult {
  rolledBack: RefMovePlan[];
  conflicts: RefMovePlan[];
}

/**
 * Outcome of squashing branches:
 * - plan = gated landing to run
 * - finish = evidenced no-change across every repo (branch diffs already on the head or empty)
 * - failed = a merge failure record was already written
 */
export type LandingOutcome =
  | { kind: "plan"; plan: MergePlan }
  | { kind: "finish" }
  | { kind: "failed" };

export interface MergeResult {
  infra?: { kind: "infra"; cause: string; details?: string };
  cancelled?: boolean;
}

export interface KeptLandResult {
  /** Parked slugs whose kept branch landed on the integration head. */
  landed: string[];
  /**
   * Parked slugs kept-land handled this pass: attempted, or ruled out on this
   * tip. Anything but a landing leaves the branch parked for the steward.
   */
  attempted: string[];
}

/** The integration head's own gate verdict, keyed by the tree it judged. */
export interface GoalHeadJudgement {
  /** The gate run that judged that tree: this wave's, or the reused one. */
  record: StepRecord;
  /** New failures on the head's tree; empty when the head is green. */
  red: CheckResult[];
}

/** The merge-gate run outcome: green checks, a red merge, or infra. */
export type MergeChecksOutcome =
  | {
      kind: "ok";
      checks: CheckResult[];
      skipCause?: Cause;
      testRuntimesFrom?: number;
    }
  | { kind: "failed" }
  | { kind: "infra"; infra?: MergeResult["infra"]; cancelled?: boolean };

/** What `squashRepo` returns: a squash commit, a conflict or failure cause, or null when the squash changed nothing. */
export type SquashOutcome = { commit: string } | { cause: Cause } | null;

/**
 * One goal-side change inventoried from a sync merge's own parents: the
 * merge-base, goal-parent and task-parent entries plus the carried path.
 * Judged later against the current head/result entries, which may come
 * from later commits. `added` has no base entry because the goal parent
 * added it outside a rename.
 */
export type SyncGoalChange =
  | {
      kind: "base";
      goalPath: string;
      carriedPath: string;
      baseEntry: string | undefined;
      goalEntry: string | undefined;
      taskEntry: string | undefined;
      renameOnly: boolean;
    }
  | {
      kind: "added";
      goalPath: string;
      goalEntry: string;
      taskEntry: string | undefined;
    };
