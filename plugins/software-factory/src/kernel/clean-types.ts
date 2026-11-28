/** What one `factory clean` removed, by kind, for the operator to read. */

export interface CleanResult {
  goalDir: string;
  /** Absolute worktree paths removed; the merge scratches are named first. */
  worktrees: string[];
  /** Goal-relative paths of temp files and directories removed. */
  tempFiles: string[];
  /** Absolute session run directories removed. */
  sessionRuns: string[];
}
