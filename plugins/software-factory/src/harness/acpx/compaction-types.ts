/** How a harness that reports no ACP compaction event says what happened. */
export interface CompactionVerdictPatterns {
  /** The session was compacted; `before`/`after` groups carry its token counts. */
  done?: string;
  /** Nothing to compact; the session stays as it is. */
  noop?: string;
  failed?: string;
  /** The harness compacts without saying so; the next turn's context size is the proof. */
  silent?: true;
}

/** What one `/compact` did to the session, and the evidence when it did not work. */
export type CompactionVerdict =
  | { kind: "compacted" }
  /** Claimed without evidence; the next turn's context size decides. */
  | { kind: "silent" }
  | { kind: "noop" }
  | { kind: "failed"; reason: string };
