/** Context-archive report shapes. */

import type { TaskStatus } from "./types.js";

export interface ArchivedTask {
  slug: string;
  status: TaskStatus;
  /** The terminal record's commit, when the terminal step recorded one. */
  commit?: string;
}

export interface ArchiveReport {
  /** Slugs this run archived, sorted; empty when there was nothing to do. */
  archived: ArchivedTask[];
  /** Live `tasks/` bytes before and after the move (FI-107 evidence). */
  liveBytesBefore: number;
  liveBytesAfter: number;
  /**
   * `accept` when nothing to archive (idempotent rerun) or live bytes shrank
   * with derivation intact; `reject` otherwise (the caller routes the turn
   * budget as an architect concern). Boundary persists each report as
   * `archive/report-<iteration>.json`.
   */
  verdict: "accept" | "reject";
}
