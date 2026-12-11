/** What one `factory clean` removed or kept, by kind, for the operator to read. */

import type { KeptWorktree } from "./worktree/types.js";

export interface CleanResult {
  goalDir: string;
  /** Absolute worktree paths removed; the merge scratches are named first. */
  worktrees: string[];
  /** Landed worktrees left in place because they hold work no turn committed. */
  keptWorktrees: KeptWorktree[];
  /** Goal-relative paths of temp files and directories removed. */
  tempFiles: string[];
  /** Absolute session run directories removed. */
  sessionRuns: string[];
}
