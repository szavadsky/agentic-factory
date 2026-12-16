/** What the wrapper writes; every field is validated on read. */
export interface ConsoleReport {
  /** The harness pid; absent on a start error. */
  pid?: number;
  /** Epoch ms of the wrapper's spawn call. */
  spawnedAt?: number;
  /** Epoch ms the wrapper observed the harness exit. */
  endedAt?: number;
  /** Harness exit code; null when ended by a signal. */
  code?: number | null;
  /** Harness exit signal. */
  signal?: string | null;
  /** Harness spawn failure message. */
  startError?: string;
}

/** The harness facts one wrapper exit yields. */
export interface ConsoleOutcome {
  /** The harness could not start; today's spawn-error message. */
  startError?: string;
  /** The harness's reported pid and spawn/exit window. */
  harness?: { pid: number; spawnedAt: number; endedAt?: number };
  /** The harness's reported exit facts. */
  exit?: { code: number | null; signal: string | null };
  /** Why the wrapper's report named no harness exit (missing or killed wrapper). */
  lost?: string;
}
