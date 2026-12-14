/** Context-archive report shapes. */

import type { TaskStatus } from "./types.js";

export interface ArchivedTask {
  slug: string;
  status: TaskStatus;
  /** The terminal record's commit, when the terminal step recorded one. */
  commit?: string;
}

/**
 * The previous re-plan turn's cached-input verdict against the FI-107
 * baseline: `accept` when in envelope, `reject` when over, and
 * `no-baseline-turn` when no usable previous architect turn exists (first
 * launch, or its counters went unreported) rather than a verdict.
 */
type ArchiveTurnStatus = "accept" | "reject" | "no-baseline-turn";

export interface ArchiveTurnBudget {
  status: ArchiveTurnStatus;
  /** Cached input tokens the previous re-plan turn read; null when unmeasured. */
  cachedInputTokens: number | null;
  /** FI-107 baseline the reading is measured against (24.2M cached input). */
  baselineCachedInputTokens: number;
  /** Iteration and seq of the measured turn; null when nothing was measured. */
  iteration: number | null;
  seq: number | null;
  /**
   * One human line: exactly "no baseline turn" when no usable previous
   * architect turn exists, otherwise the accept/reject reading.
   */
  detail: string;
}

export interface ArchiveReport {
  /** Slugs this run archived, sorted; empty when there was nothing to do. */
  archived: ArchivedTask[];
  /** Live `tasks/` bytes before and after the move (FI-107 evidence). */
  liveBytesBefore: number;
  liveBytesAfter: number;
  /**
   * UTF-8 bytes of the previous iteration's rendered pack, the context the
   * measured re-plan turn read; null when none was rendered. Falls back to
   * that turn's recorded iteration-pack bytes when the pack file itself is gone.
   */
  packBytes: number | null;
  /** The previous re-plan turn's cached input against the FI-107 baseline. */
  turnBudget: ArchiveTurnBudget;
  /**
   * `accept` when nothing to archive (idempotent rerun) or live bytes shrank
   * with derivation intact; `reject` otherwise. Boundary persists each report
   * as `archive/report-<iteration>.json`; a turn-budget reject, not this move
   * verdict, routes an architect concern into the pack.
   */
  verdict: "accept" | "reject";
}
