/** The CLI's run-lock shapes, held apart from the lock's file operations. */

/** The lock file's payload: who holds the task and since when. */
export interface LockData {
  pid: number;
  host: string;
  start: string;
  startedAt?: string | null;
  /** Id the holder's seam markers carry; absent in a lock from an older pin. */
  launchId?: string;
}

/**
 * The goal lock's state: a held probe means a live launch holds the goal lock,
 * so every unended record is its live turn; a free probe means no launch owns
 * the unended records.
 */
export interface GoalLockProbe {
  free: boolean;
  lockInfo?: LockData;
}

/** A held lock, and the release that removes it when this process still owns it. */
export interface RunLockHandle {
  lockPath: string;
  /** Path to the ledger recording this run. */
  ledgerPath: string;
  /** True when this handle was acquired by taking over a stale lock. */
  tookOver: boolean;
  /** The dead holder's launch id on a takeover, when its lock recorded one. */
  previousLaunchId?: string;
  release: () => void;
}

/** Options `acquireRunLock` reads: where the lock lives and whether to journal a takeover. */
export interface AcquireRunLockOptions {
  runtimeDir?: string;
  worktreeRoot?: string;
  taskDir?: string;
  onTakeover?: (info: { previousLock?: LockData; newLock: LockData }) => void;
  /** Called when the prior launch ledger could not be reaped (process table unavailable or ownership unproven); the ledger is preserved for the next claim. */
  onLedgerUnresolved?: (info: {
    task: string;
    ledgerPath: string;
    previousLock?: LockData;
  }) => void;
}
