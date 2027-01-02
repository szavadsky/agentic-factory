/** Options for one turn/script lease acquisition. */
export interface TurnLeaseOptions {
  signal?: AbortSignal;
  waitMs?: number;
  waitsPath?: string;
  priority?: number;
  /** Whether to write the lease file for this acquisition. */
  writeLeaseFile?: boolean;
  /** Heartbeat TTL in ms for this lease, or `false` to disable heartbeating. */
  heartbeatTtlMs?: number | false;
}

/** Options for acquiring a script slot. */
export interface ScriptSlotOptions extends TurnLeaseOptions {
  /** Whether to reserve this slot for progress. */
  reserveForProgress?: boolean;
}
