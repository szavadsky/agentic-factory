/** Public shapes for the machine-wide SQLite lease store. */

import type { Os } from "./os/types.js";
import type {
  NormalizedBackpressureRule,
  SemaphoreBackpressureRule,
} from "./semaphores-types.js";

/** One named semaphore permit requested as part of a lease. */
export interface LeaseSemaphoreRequest {
  name: string;
  max: number;
  /** Config file path that declared this semaphore and max (shown on conflict). */
  declaredIn: string;
  /**
   * Scope isolating this semaphore. Omit (or pass `"machine"`) for machine-wide
   * limits declared in local config; pass `repoLeaseScope(repoRoot)` for
   * repo-declared limits shared across that repo's worktrees and launches.
   */
  scope?: string;
  /** Optional backpressure rules targeting names in this semaphore's scope. */
  backpressure?: readonly SemaphoreBackpressureRule[];
}

/** Optional minimum machine resources a lease reserves alongside permits. */
export interface LeaseResourceMinimum {
  cores?: number;
  memoryMb?: number;
  cpuPercent?: number;
}

/** The contract request passed to `acquireLease`. */
export interface LeaseRequest {
  semaphores: readonly LeaseSemaphoreRequest[];
  minimum?: LeaseResourceMinimum;
  /** Kernel priority rank; lower numbers are served first, then arrival order. */
  priority: number;
  /** Maximum time spent waiting in the queue before failing with a timeout. */
  waitLimitMs: number;
}

/** One distinct conflicting declaration reported for a semaphore key. */
export interface LeaseDeclarationEntry {
  max: number;
  declaredIn: string;
}

/** Live processes declaring different maxima for the same `(scope, name)`. */
export interface LeaseSemaphoreConflict {
  scope: string;
  name: string;
  /** Lowest maximum among all live holders and waiters; binds everyone. */
  effectiveMax: number;
  declarations: LeaseDeclarationEntry[];
}

/** Snapshot of one held lease or waiting request in the store. */
export interface LeaseSnapshotEntry {
  id: number;
  ownerPid: number;
  ownerStartTime?: string;
  ownerBootId?: string;
  priority: number;
  enqueuedAt: number;
  grantedAt?: number;
  /** Time spent waiting in the queue (ms). */
  waitMs: number;
  /** Time held since grant (ms); present only when held. */
  runMs?: number;
  semaphores: {
    scope: string;
    name: string;
    max: number;
    declaredIn: string;
  }[];
  minimum?: LeaseResourceMinimum;
}

/** Read-only snapshot of live leases, waiting requests and conflicts. */
export interface LeaseStoreStatus {
  holds: LeaseSnapshotEntry[];
  waiting: LeaseSnapshotEntry[];
  conflicts: LeaseSemaphoreConflict[];
}

/** A held lease; bound to a scope with `await using` (`AsyncDisposable`). */
export interface Lease extends AsyncDisposable {
  readonly id: number;
  readonly ownerPid: number;
  readonly ownerStartTime?: string;
  readonly ownerBootId?: string;
  readonly semaphores: readonly {
    scope: string;
    name: string;
    max: number;
    declaredIn: string;
  }[];
  readonly minimum?: LeaseResourceMinimum;
  readonly grantedAt: number;
  /** Milliseconds spent waiting in the queue before grant. */
  readonly waitMs: number;
  /** Conflicts affecting any semaphore in this lease observed at grant time. */
  readonly conflicts: readonly LeaseSemaphoreConflict[];
  /** Releases all permits and reservations atomically; idempotent. */
  release(): Promise<void>;
}

/** OS probes the lease store uses to detect dead processes and reused PIDs. */
export type LeaseOsProbes = Pick<
  Os,
  "isProcessAlive" | "processStartTime" | "bootId"
>;

/** Optional overrides for `acquireLease` (store path, probes, abort, fairness). */
export interface AcquireLeaseOptions {
  /** Override the SQLite store file path; defaults to `defaultLeaseStorePath()`. */
  dbPath?: string;
  /** Override OS liveness and identity probes; defaults to `hostOs()`. */
  os?: LeaseOsProbes;
  /** Override the owning process id; defaults to `process.pid`. */
  pid?: number;
  /** Cancels a queued wait with `LeaseAbortedError`. */
  signal?: AbortSignal;
  /** Poll interval while waiting in the queue (ms). */
  pollMs?: number;
  /** Override the wall clock (epoch ms). */
  now?: () => number;
  /**
   * Maximum number of earlier-overlapping requests that may be passed before a
   * blocked waiter reserves its keys and prevents starvation.
   */
  skipLimit?: number;
  /** Called whenever the conflict set affecting this request changes while waiting. */
  onConflict?: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
}

/** Internal normalized semaphore declaration keyed by `(scope, name)`. */
export interface NormalizedSemaphore {
  scope: string;
  name: string;
  max: number;
  declaredIn: string;
  backpressure: readonly NormalizedBackpressureRule[];
}

/** Internal SQLite row shape for the `leases` table. */
export interface LeaseRow {
  id: number;
  owner_pid: number;
  owner_start_time: string | null;
  owner_boot_id: string | null;
  priority: number;
  enqueued_at: number;
  granted_at: number | null;
  state: "waiting" | "held";
  wait_limit_ms: number;
  min_cores: number | null;
  min_memory_mb: number | null;
  min_cpu_percent: number | null;
  skip_count: number;
}

/** Internal SQLite row shape for the `lease_semaphores` table. */
export interface SemaphoreRow {
  lease_id: number;
  scope: string;
  name: string;
  max: number;
  declared_in: string;
}

/** Internal SQLite row shape for the `lease_backpressure_rules` table. */
export interface LeaseBackpressureRuleRow {
  lease_id: number;
  scope: string;
  name: string;
  rule_json: string;
}

/** Optional overrides for reading lease store status. */
export interface ReadLeaseStatusOptions {
  dbPath?: string;
  os?: LeaseOsProbes;
  now?: () => number;
}

/** Optional overrides for releasing a lease by id across processes. */
export interface ReleaseLeaseOptions {
  dbPath?: string;
  os?: LeaseOsProbes;
  now?: () => number;
  skipLimit?: number;
}
