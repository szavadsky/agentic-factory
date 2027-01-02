/** Public shapes for the machine-wide SQLite lease store. */

import type { Database } from "bun:sqlite";
import type { LeaseLostError } from "./lease-store-errors.js";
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
  /** Optional tier used to order contention for this semaphore; omitted defaults to 0. */
  tier?: number;
  /** Optional backpressure rules targeting names in this semaphore's scope. */
  backpressure?: readonly SemaphoreBackpressureRule[];
  /** Hold every slot of this semaphore exclusively (used by rerun-alone gates). */
  allSlots?: boolean;
}

/** Optional minimum machine resources a lease reserves alongside permits. */
export interface LeaseResourceMinimum {
  cores?: number;
  memoryMb?: number;
  cpuPercent?: number;
}

/** Resource dimension checked for a lease minimum. */
export type LeaseResourceKind = "cores" | "memoryMb" | "cpuPercent";

/** One reason a waiting lease request cannot be granted yet. */
export type LeaseWaitReason =
  | {
      kind: "semaphore";
      scope: string;
      name: string;
      held: number;
      limit: number;
      /** True when blocked because an earlier starved waiter reserved this key. */
      reservedByStarved?: boolean;
    }
  | {
      kind: LeaseResourceKind;
      required: number;
      available: number;
      reserved: number;
      total: number;
      /** True when blocked because an earlier starved waiter reserved this resource. */
      reservedByStarved?: boolean;
    };

/** Static total capacity of this machine. */
export interface MachineCapacity {
  totalCores: number;
  totalMemoryMb: number;
}

/** Measured machine capacity and currently free resources before live reservations. */
export interface MachineResourceSnapshot extends MachineCapacity {
  freeCores?: number;
  freeMemoryMb?: number;
  freeCpuPercent?: number;
}

/** Cumulative resources reserved by currently held live leases. */
export interface ReservedResources {
  cores: number;
  memoryMb: number;
  cpuPercent: number;
}

/** One CPU tick snapshot across all logical cores. */
export interface CpuTimesSample {
  idle: number;
  total: number;
}

/** The previous CPU reading of a caller that samples repeatedly. */
export interface CpuHistory {
  previous?: { times: CpuTimesSample; busy: number; at: number };
}

/** One resource minimum that exceeds this machine's total capacity. */
export interface UnmeetableMinimum {
  resource: LeaseResourceKind;
  requested: number;
  total: number;
  message: string;
}

/** Injectable OS probes for `sampleMachineResources` and `readMachineCapacity`. */
export interface ResourceProbeDeps {
  cpus?: () => {
    times: {
      user: number;
      nice: number;
      sys: number;
      idle: number;
      irq: number;
    };
  }[];
  totalmem?: () => number;
  freemem?: () => number;
  /** Delay between the two samples of a first CPU reading (ms). */
  cpuSampleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The contract request passed to `acquireLease`. */
export interface LeaseRequest {
  semaphores: readonly LeaseSemaphoreRequest[];
  minimum?: LeaseResourceMinimum;
  /** Absent defaults to FACTORY_LEASE_PRIORITY, else 0. */
  priority?: number;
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
    tier: number;
    allSlots?: boolean;
  }[];
  minimum?: LeaseResourceMinimum;
  /** Why this waiting request is currently blocked; omitted when held or unknown. */
  waitingFor?: LeaseWaitReason[];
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
  /** Opaque token identifying this lease (or the covering outer lease when fully nested). */
  readonly token: string;
  /** Covering outer tokens followed by this lease's own token when one was acquired. */
  readonly lineageTokens: readonly string[];
  /** True when at least one requested semaphore was covered by an outer live lease. */
  readonly nested: boolean;
  /** Requested semaphores already covered by an outer live lease (not counted twice). */
  readonly coveredSemaphores: readonly { scope: string; name: string }[];
  /** Path to the temporary or configured lease token file, when written. */
  readonly leaseFile?: string;
  readonly ownerPid: number;
  readonly ownerStartTime?: string;
  readonly ownerBootId?: string;
  readonly semaphores: readonly {
    scope: string;
    name: string;
    max: number;
    declaredIn: string;
    tier: number;
  }[];
  readonly minimum?: LeaseResourceMinimum;
  readonly grantedAt: number;
  /** Milliseconds spent waiting in the queue before grant. */
  readonly waitMs: number;
  /** Conflicts affecting any semaphore in this lease observed at grant time. */
  readonly conflicts: readonly LeaseSemaphoreConflict[];
  /** Environment variables exposing this lease lineage to child processes. */
  env(): Record<string, string>;
  /**
   * Binds a spawned child PID to this lease so descendants running with a
   * cleared environment still recognise this exact lease via process ancestry.
   */
  bindChild(pid: number): void;
  /**
   * Lifetime-binds both the command and the original owner, keeping liveness
   * true while the command runs and across the owner's descendant drain gap,
   * matching the start time so a reused pid does not.
   */
  bindCommand(pid: number): void;
  /**
   * Returns ownership to the creating process after the bound command
   * exits while its descendants are still draining, so the lease is
   * again owned by the process that created it.
   */
  restoreOwner(): void;
  /** Releases all permits and reservations atomically; idempotent. */
  release(): Promise<void>;
  /** Synchronous release for `process.on("exit", ...)`; idempotent. */
  releaseSync(): void;
}

/** OS probes the lease store uses to detect dead processes, reused PIDs, and ancestry. */
export type LeaseOsProbes = Pick<
  Os,
  "isProcessAlive" | "processStartTime" | "bootId"
> &
  Partial<
    Pick<
      Os,
      | "processes"
      | "processLineage"
      | "pidNamespace"
      | "isProcessAliveInNamespace"
    >
  >;

/** Optional overrides for `acquireLease` (store path, probes, abort, fairness, nesting). */
export interface AcquireLeaseOptions {
  /** Override the SQLite store file path; defaults to `defaultLeaseStorePath()`. */
  dbPath?: string;
  /** Explicit shared wait log; defaults to the process environment's log. */
  waitsPath?: string;
  /** Override OS liveness and identity probes; defaults to `hostOs()`. */
  os?: LeaseOsProbes;
  /** Override the owning process id; defaults to `process.pid`. */
  pid?: number;
  /** Override the environment consulted for outer lease token/file vars. */
  env?: NodeJS.ProcessEnv;
  /** Explicit outer lease tokens recognised alongside env and mounted lease files. */
  outerTokens?: readonly string[];
  /** Explicit lease token file path read alongside `FACTORY_LEASE_FILE` and container default. */
  leaseFile?: string;
  /**
   * Marks this lease as covering strict descendants via `owner_pid` ancestry
   * (used by single-owner wrapper processes such as `gates.sh` and `run-tests.ts`).
   */
  inheritable?: boolean;
  /**
   * Writes a JSON lease token file with the lease lineage before returning and
   * removes it on release. `true` chooses a temp path; a string uses that path.
   */
  writeLeaseFile?: boolean | string;
  /** Called once when this acquire enters the wait queue. */
  onWait?: () => void;
  /**
   * Join an existing waiting or held lease row of the same owner identity and
   * the same semaphores instead of inserting a second row.
   */
  joinOwner?: boolean;
  /** Cancels a queued wait with `LeaseAbortedError`. */
  signal?: AbortSignal;
  /** Poll interval while waiting in the queue (ms). */
  pollMs?: number;
  /** Override the wall clock (epoch ms). */
  now?: () => number;
  /**
   * Maximum number of times the oldest overlapping request may be passed by
   * later requests before it reserves its keys and prevents starvation.
   */
  skipLimit?: number;
  /** Called whenever the conflict set affecting this request changes while waiting. */
  onConflict?: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  /**
   * Called when a held lease's heartbeat finds its store row was lost. Without
   * it the loss is one warning and the holder keeps running.
   */
  onLeaseLost?: (error: LeaseLostError) => void;
  /**
   * Override machine resource sampling for tests or callers with a custom probe.
   * Receives the union of requested resource kinds as a `LeaseResourceMinimum`.
   */
  resources?: (
    minimum?: LeaseResourceMinimum,
  ) => MachineResourceSnapshot | Promise<MachineResourceSnapshot>;
  /**
   * Cross-namespace heartbeat TTL in ms. While the returned `Lease` handle is
   * held, it renews `heartbeat_at` / `expires_at`. A foreign namespace that
   * cannot inspect the owner treats an expired heartbeat as dead only after it
   * has stayed unchanged for another full TTL. Pass `false` for detached
   * script-form leases whose CLI exits before the owning process finishes.
   */
  heartbeatTtlMs?: number | false;
}

/** Context for one waiting lease's poll loop. */
export interface WaitForLeaseGrantContext {
  db: Database;
  leaseId: number;
  token: string;
  enqueuedAt: number;
  heartbeatTtlMs: number | undefined;
  ownerPid: number;
  waitLimitMs: number;
  deadline: number;
  pollMs: number;
  skipLimit: number;
  hasMinimum: boolean;
  semaphores: readonly NormalizedSemaphore[];
  os: NonNullable<AcquireLeaseOptions["os"]>;
  now: () => number;
  signal: AbortSignal | undefined;
  notifyConflicts: (conflicts: readonly LeaseSemaphoreConflict[]) => void;
  sampleResources: (
    minimums: readonly (LeaseResourceMinimum | undefined)[],
  ) => Promise<MachineResourceSnapshot | undefined>;
}

/** Internal normalized semaphore declaration keyed by `(scope, name)`. */
export interface NormalizedSemaphore {
  scope: string;
  name: string;
  max: number;
  declaredIn: string;
  tier: number;
  backpressure: readonly NormalizedBackpressureRule[];
  allSlots: boolean;
}

/** Owners holding reservations, keyed by semaphore key `(scope, name)` or resource kind. */
export type ReservationOwners<K extends string = string> = Map<K, Set<number>>;

/** What one renewal loop needs; posted to the worker as is. */
export interface HeartbeatStart {
  dbPath: string;
  id: number;
  token: string;
  ttlMs: number;
  intervalMs: number;
  clockBase: number;
  epochBase: number;
}

export type HeartbeatReport =
  { type: "lost"; detail: string } | { type: "error"; detail: string };

/** Internal SQLite row shape for the `leases` table. */
export interface LeaseRow {
  id: number;
  token: string | null;
  pid_ns: string | null;
  inheritable: number;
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
  waiting_for: string | null;
  heartbeat_at: number | null;
  expires_at: number | null;
}

/** Minimal lease fields needed to decide whether a dead lease can be pruned. */
export type DeadLease = Pick<LeaseRow, "id" | "heartbeat_at" | "expires_at">;

/** Internal SQLite row shape for the `lease_semaphores` table. */
export interface SemaphoreRow {
  lease_id: number;
  scope: string;
  name: string;
  max: number;
  declared_in: string;
  tier: number;
  all_slots: number;
}

/** Internal SQLite row shape for the `lease_backpressure_rules` table. */
export interface LeaseBackpressureRuleRow {
  lease_id: number;
  scope: string;
  name: string;
  rule_json: string;
}

/** A waiting or held lease row of the same owner identity and semaphores to join. */
export interface JoinableLease {
  id: number;
  token: string;
  state: "waiting" | "held";
  enqueuedAt: number;
  grantedAt: number | null;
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
