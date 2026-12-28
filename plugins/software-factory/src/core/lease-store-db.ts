/**
 * SQLite storage primitives for the machine-wide lease store.
 *
 * Uses `bun:sqlite` in WAL mode with `BEGIN IMMEDIATE` transactions so
 * multi-semaphore acquisition and dead-owner eviction are atomic across
 * processes.
 */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  LeaseOsProbes,
  LeaseResourceMinimum,
  LeaseRow,
  NormalizedSemaphore,
  SemaphoreRow,
} from "./lease-store-types.js";

const BUSY_RETRY_LIMIT = 80;
const BUSY_RETRY_BASE_MS = 5;
const BUSY_RETRY_CAP_MS = 50;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS leases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT,
  pid_ns TEXT,
  inheritable INTEGER NOT NULL DEFAULT 0,
  owner_pid INTEGER NOT NULL,
  owner_start_time TEXT,
  owner_boot_id TEXT,
  priority INTEGER NOT NULL,
  enqueued_at INTEGER NOT NULL,
  granted_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'held')),
  wait_limit_ms INTEGER NOT NULL,
  min_cores REAL,
  min_memory_mb REAL,
  min_cpu_percent REAL,
  skip_count INTEGER NOT NULL DEFAULT 0,
  waiting_for TEXT,
  heartbeat_at INTEGER,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS lease_semaphores (
  lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  max INTEGER NOT NULL CHECK (max >= 1),
  declared_in TEXT NOT NULL,
  PRIMARY KEY (lease_id, scope, name)
);

CREATE TABLE IF NOT EXISTS lease_children (
  lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  child_pid INTEGER NOT NULL,
  child_start_time TEXT,
  PRIMARY KEY (lease_id, child_pid)
);

CREATE INDEX IF NOT EXISTS idx_leases_state_priority
  ON leases (state, priority, enqueued_at, id);

CREATE INDEX IF NOT EXISTS idx_lease_semaphores_key
  ON lease_semaphores (scope, name);

CREATE INDEX IF NOT EXISTS idx_lease_children_pid
  ON lease_children (child_pid);

CREATE TABLE IF NOT EXISTS lease_backpressure_rules (
  lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  rule_json TEXT NOT NULL,
  PRIMARY KEY (lease_id, scope, name)
);

CREATE TABLE IF NOT EXISTS lease_backpressure_active (
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  trigger_at INTEGER NOT NULL,
  release_at INTEGER NOT NULL,
  limit_value INTEGER NOT NULL,
  PRIMARY KEY (scope, source, target, trigger_at, release_at, limit_value)
);
`;

/** Returns the set of column names currently present on the `leases` table. */
function leaseTableColumns(db: Database): Set<string> {
  return new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(leases)")
      .all()
      .map((col) => col.name),
  );
}

const MIGRATED_LEASE_COLUMNS: readonly [string, string][] = [
  ["token", "TEXT"],
  ["pid_ns", "TEXT"],
  ["inheritable", "INTEGER NOT NULL DEFAULT 0"],
  ["waiting_for", "TEXT"],
  ["heartbeat_at", "INTEGER"],
  ["expires_at", "INTEGER"],
];

function migrateLeasesTable(db: Database): void {
  const columns = leaseTableColumns(db);
  for (const [name, definition] of MIGRATED_LEASE_COLUMNS) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE leases ADD COLUMN ${name} ${definition};`);
    }
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_leases_token ON leases (token);",
  );
}

function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked|sqlite_busy|sqlite_locked/i.test(
    err.message,
  );
}

function waitBusyBackoff(attempt: number): void {
  const delay = Math.min(
    BUSY_RETRY_CAP_MS,
    BUSY_RETRY_BASE_MS + Math.floor(Math.random() * (attempt + 1) * 2),
  );
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}

/** Retries synchronous SQLite operations that hit transient lock contention. */
export function retryOnBusy<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyError(err) || attempt >= BUSY_RETRY_LIMIT) throw err;
      waitBusyBackoff(attempt);
    }
  }
}

/** Opens (and creates/migrates if needed) the SQLite lease database. */
export function openLeaseDatabase(dbPath: string): Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  try {
    retryOnBusy(() => {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA foreign_keys = ON;");
    });
    withImmediateTransaction(db, (tx) => {
      tx.exec(SCHEMA_SQL);
      migrateLeasesTable(tx);
    });
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Runs `fn` inside one `BEGIN IMMEDIATE` transaction, retrying on transient lock contention. */
export function withImmediateTransaction<T>(
  db: Database,
  fn: (db: Database) => T,
): T {
  return retryOnBusy(() => {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn(db);
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // SQLite may have already rolled back on a fatal lock/IO error.
      }
      throw err;
    }
  });
}

function isCrossNamespaceOwnerAlive(
  owner: {
    pid: number;
    startTime: string | null;
    pidNs: string;
    expiresAt?: number | null;
  },
  os: LeaseOsProbes,
  now: number,
): boolean {
  const hasExpiry = owner.expiresAt !== undefined && owner.expiresAt !== null;
  if (hasExpiry && now < owner.expiresAt!) return true;
  const nsAlive = os.isProcessAliveInNamespace?.(
    owner.pidNs,
    owner.pid,
    owner.startTime ?? undefined,
  );
  return nsAlive ?? !hasExpiry;
}

/**
 * Whether a stored lease owner is still the same live process.
 *
 * Dead when: boot id changed, `isProcessAlive` returns false (same PID
 * namespace), readable `processStartTime` differs (PID reuse), or for a
 * foreign PID namespace when namespace-aware probing proves reuse or the
 * store's heartbeat expiry has elapsed with no visible live process.
 */
export function isLeaseOwnerAlive(
  owner: {
    pid: number;
    startTime: string | null;
    bootId: string | null;
    pidNs?: string | null;
    heartbeatAt?: number | null;
    expiresAt?: number | null;
  },
  os: LeaseOsProbes,
  now: number = Date.now(),
): boolean {
  if (owner.bootId !== null) {
    const currentBoot = os.bootId();
    if (currentBoot !== undefined && currentBoot !== owner.bootId) return false;
  }
  const currentPidNs = os.pidNamespace?.();
  if (
    owner.pidNs !== undefined &&
    owner.pidNs !== null &&
    currentPidNs !== undefined &&
    currentPidNs !== owner.pidNs
  ) {
    return isCrossNamespaceOwnerAlive(
      {
        pid: owner.pid,
        startTime: owner.startTime,
        pidNs: owner.pidNs,
        expiresAt: owner.expiresAt,
      },
      os,
      now,
    );
  }
  if (!os.isProcessAlive(owner.pid)) return false;
  if (owner.startTime !== null) {
    const currentStart = os.processStartTime(owner.pid);
    if (currentStart === undefined) {
      return os.isProcessAlive(owner.pid);
    }
    if (currentStart !== owner.startTime) return false;
  }
  return true;
}

/** Loads all active lease rows and their associated semaphore rows. */
export function loadAllRows(db: Database): {
  leases: LeaseRow[];
  semaphoresByLease: Map<number, SemaphoreRow[]>;
} {
  const columns = leaseTableColumns(db);
  // Older lease DBs may predate the nested/inheritable owner columns or
  // waiting_for; supply the same defaults migrations would add so reads stay
  // safe.
  const leases = db
    .query<LeaseRow, []>(
      `SELECT id,
              ${columns.has("token") ? "token" : "NULL AS token"},
              ${columns.has("pid_ns") ? "pid_ns" : "NULL AS pid_ns"},
              ${columns.has("inheritable") ? "inheritable" : "0 AS inheritable"},
              owner_pid, owner_start_time, owner_boot_id,
              priority, enqueued_at, granted_at, state, wait_limit_ms,
              min_cores, min_memory_mb, min_cpu_percent, skip_count,
              ${columns.has("waiting_for") ? "waiting_for" : "NULL AS waiting_for"},
              ${columns.has("heartbeat_at") ? "heartbeat_at" : "NULL AS heartbeat_at"},
              ${columns.has("expires_at") ? "expires_at" : "NULL AS expires_at"}
         FROM leases
        ORDER BY id ASC`,
    )
    .all();
  const semRows = db
    .query<SemaphoreRow, []>(
      `SELECT lease_id, scope, name, max, declared_in
         FROM lease_semaphores
        ORDER BY scope ASC, name ASC`,
    )
    .all();
  const semaphoresByLease = new Map<number, SemaphoreRow[]>();
  for (const row of semRows) {
    const list = semaphoresByLease.get(row.lease_id);
    if (list !== undefined) list.push(row);
    else semaphoresByLease.set(row.lease_id, [row]);
  }
  return { leases, semaphoresByLease };
}

/** Deletes all held and waiting leases whose owning process is dead, reused, or expired across namespaces. */
export function pruneDeadLeases(
  db: Database,
  os: LeaseOsProbes,
  now: number = Date.now(),
): number {
  const rows = db
    .query<
      Pick<
        LeaseRow,
        | "id"
        | "owner_pid"
        | "owner_start_time"
        | "owner_boot_id"
        | "pid_ns"
        | "heartbeat_at"
        | "expires_at"
      >,
      []
    >(
      `SELECT id, owner_pid, owner_start_time, owner_boot_id, pid_ns,
              heartbeat_at, expires_at
         FROM leases`,
    )
    .all();
  const deleteStmt = db.query("DELETE FROM leases WHERE id = ?");
  let pruned = 0;
  for (const row of rows) {
    const alive = isLeaseOwnerAlive(
      {
        pid: row.owner_pid,
        startTime: row.owner_start_time,
        bootId: row.owner_boot_id,
        pidNs: row.pid_ns,
        heartbeatAt: row.heartbeat_at,
        expiresAt: row.expires_at,
      },
      os,
      now,
    );
    if (!alive) {
      deleteStmt.run(row.id);
      pruned += 1;
    }
  }
  return pruned;
}

/** Inserts a new waiting lease row and its deduplicated semaphore rows. */
export function insertWaitingLease(
  db: Database,
  input: {
    token: string;
    pidNs: string | undefined;
    inheritable: boolean;
    ownerPid: number;
    ownerStartTime: string | undefined;
    ownerBootId: string | undefined;
    priority: number;
    enqueuedAt: number;
    waitLimitMs: number;
    minimum: LeaseResourceMinimum | undefined;
    semaphores: readonly NormalizedSemaphore[];
    heartbeatAt?: number | undefined;
    expiresAt?: number | undefined;
  },
): number {
  const result = db
    .query<
      { id: number },
      [
        string,
        string | null,
        number,
        number,
        string | null,
        string | null,
        number,
        number,
        number,
        number | null,
        number | null,
        number | null,
        number | null,
        number | null,
      ]
    >(
      `INSERT INTO leases (
         token, pid_ns, inheritable,
         owner_pid, owner_start_time, owner_boot_id,
         priority, enqueued_at, state, wait_limit_ms,
         min_cores, min_memory_mb, min_cpu_percent,
         heartbeat_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .get(
      input.token,
      input.pidNs ?? null,
      input.inheritable ? 1 : 0,
      input.ownerPid,
      input.ownerStartTime ?? null,
      input.ownerBootId ?? null,
      input.priority,
      input.enqueuedAt,
      input.waitLimitMs,
      input.minimum?.cores ?? null,
      input.minimum?.memoryMb ?? null,
      input.minimum?.cpuPercent ?? null,
      input.heartbeatAt ?? null,
      input.expiresAt ?? null,
    );
  if (result === null) {
    throw new Error("failed to insert waiting lease row");
  }
  const insertSem = db.query(
    `INSERT INTO lease_semaphores (lease_id, scope, name, max, declared_in)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertRule = db.query(
    "INSERT INTO lease_backpressure_rules (lease_id, scope, name, rule_json) VALUES (?, ?, ?, ?)",
  );
  for (const sem of input.semaphores) {
    insertSem.run(result.id, sem.scope, sem.name, sem.max, sem.declaredIn);
    if (sem.backpressure.length > 0) {
      insertRule.run(
        result.id,
        sem.scope,
        sem.name,
        JSON.stringify(sem.backpressure),
      );
    }
  }
  return result.id;
}

/** Reads a single lease row's state and grant timestamp. */
export function readLeaseRowState(
  db: Database,
  leaseId: number,
):
  | { state: "waiting" | "held"; enqueuedAt: number; grantedAt: number | null }
  | undefined {
  const row = db
    .query<
      {
        state: "waiting" | "held";
        enqueued_at: number;
        granted_at: number | null;
      },
      [number]
    >("SELECT state, enqueued_at, granted_at FROM leases WHERE id = ?")
    .get(leaseId);
  if (row === null) return undefined;
  return {
    state: row.state,
    enqueuedAt: row.enqueued_at,
    grantedAt: row.granted_at,
  };
}

/** Records a spawned child PID bound to a held lease for cleared-env ancestry matching. */
export function insertLeaseChild(
  db: Database,
  leaseId: number,
  childPid: number,
  childStartTime: string | undefined,
): void {
  db.query(
    `INSERT INTO lease_children (lease_id, child_pid, child_start_time)
     VALUES (?, ?, ?)
     ON CONFLICT (lease_id, child_pid) DO UPDATE
       SET child_start_time = excluded.child_start_time`,
  ).run(leaseId, childPid, childStartTime ?? null);
}

/** Deletes a lease row (cascading to its semaphores and bound children). */
export function deleteLeaseRow(db: Database, leaseId: number): boolean {
  const result = db.query("DELETE FROM leases WHERE id = ?").run(leaseId);
  return result.changes > 0;
}
