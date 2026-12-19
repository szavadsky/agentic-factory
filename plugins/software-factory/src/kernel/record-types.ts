/** The record shapes `record.ts` writes. */

/** One gate that went red, then green on the same tree: its red-run failures. */
export interface GateFlake {
  gate: string;
  tests: string[];
}

/**
 * One child agent a step's harness session spawned, as its registry names it:
 * the spawn name, the agent definition it ran, and its transcript when kept.
 */
export interface SpawnRef {
  /** The spawn name the harness assigned; `agent://` addresses it. */
  name: string;
  /** The agent definition the spawn ran (for example `scout` or `task`). */
  kind: string;
  /** The spawn's session/transcript file, when the harness keeps one. */
  transcript?: string;
}

/**
 * One git ref update a step declares before it makes it. The start record
 * carries the plan; the end record carries the moves that stayed landed. An
 * empty list marks a rolled-back journal resolved.
 */
export interface RefMovePlan {
  /** Absolute root of the repository whose ref moves. */
  repoRoot: string;
  /** Full ref name, such as `refs/heads/main`. */
  ref: string;
  /** Integration head the ref held before the move; empty when it did not exist. */
  from: string;
  /** Planned squash commit to move the ref to; empty when the move deletes it. */
  to: string;
}

/** One repo checkout to probe at spike finish time, with its own commit and permanent owner path. */
export interface SpikeFinishTarget {
  reportRepo: string;
  probeDir?: string;
  commit?: string;
}

/** One checkout and the commit in that checkout whose tree is probed for a spike report. */
export interface SpikeReportTarget {
  worktree: string;
  commit: string;
}

/**
 * A spike's finding text and, when the finish record named one, its sealed
 * finish reference. The reference is carried even when the sealed report is
 * unreadable, so a pack can name the missing copy beside a fallback finding.
 */
export interface SpikeFindingDetail {
  /** Trimmed finding text; undefined when no report or outcome summary is readable. */
  finding?: string;
  /** The finish record's `<commit>:<report path>` ref — set whenever the finish record named a reference, even when that report is unreadable. */
  report?: string;
  /** Checkout owning `report`'s commit; the primary repo when the record named none. Set whenever `report` is set. */
  reportRepo?: string;
  /** True only when `finding` is the sealed report's own text. */
  reportResolved?: boolean;
}

/** A continuation repo missing its predecessor branch started from the goal branch. */
export interface BaseFallback {
  repoRoot: string;
  predecessorBranch: string;
  goalBranch: string;
}
