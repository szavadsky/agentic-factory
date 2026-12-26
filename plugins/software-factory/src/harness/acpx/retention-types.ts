/** Shapes for the launch-time global acpx session store cleanup. */

export interface AcpxSessionRetentionOptions {
  /** Artifacts older than this many hours are removed. */
  retentionHours: number;
  /**
   * Explicit user home override for tests: names the user store root and the
   * factory homes root; production defaults use env rules for the store and
   * `os.homedir()` for factory homes.
   */
  homeDir?: string;
  /** The global acpx sessions store; defaults to `<homeDir>/.acpx/sessions`. */
  sessionsDir?: string;
  /** Clock override in epoch milliseconds; defaults to Date.now(). */
  now?: number;
  /** Process liveness check; defaults to the host's. */
  isProcessAlive?: (pid: number) => boolean;
}

export interface AcpxSessionRetentionResult {
  /** Epoch milliseconds before which artifacts are stale. */
  cutoffMs: number;
  /** Session records removed. */
  removedRecords: number;
  removedCompanionFiles: number;
  removedTempEntries: number;
  /** Factory-owned raw-agent acpx homes removed after their store emptied. */
  removedHomes: number;
  preservedActiveSessions: number;
  preservedRecentSessions: number;
  bytesFreed: number;
  /** Best-effort removal or inspection failures, one entry per path. */
  failures: string[];
}
