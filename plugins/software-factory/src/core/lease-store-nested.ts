/**
 * Nested-lease recognition and outer-lease publication helpers.
 *
 * An outer lease can be recognised by a child requesting the same semaphore
 * through three mechanisms:
 * 1. An opaque token carried in `FACTORY_LEASE_TOKEN` (comma-separated).
 * 2. Process ancestry (`ppid` chain) in the same PID namespace when the
 *    environment was cleared: exact bound children (`lease_children`) or
 *    explicitly `inheritable` single-owner wrapper leases (`leases.owner_pid`).
 * 3. A read-only JSON lease file pointed to by `FACTORY_LEASE_FILE` or
 *    mounted by a container wrapper at `CONTAINER_LEASE_FILE` when both the
 *    environment and the host PID namespace are hidden.
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { isENOENT } from "./fs.js";
import { removeFileSync, renameSyncWithRetry } from "./fs-retry.js";
import { semaphoreKey } from "./lease-store-backpressure.js";
import type { LeaseOsProbes, ReservedResources } from "./lease-store-types.js";

/** Environment variable carrying comma-separated outer lease tokens. */
export const LEASE_TOKEN_ENV = "FACTORY_LEASE_TOKEN";

/** Environment variable pointing to a mounted outer lease token file. */
export const LEASE_FILE_ENV = "FACTORY_LEASE_FILE";

/**
 * Default container mount path for a read-only outer lease file when a
 * wrapper hides both the environment and the host PID namespace.
 * `/dev` is a fresh tmpfs inside standard container sandboxes, so mounting here
 * requires no writable host path and leaves no stray file behind.
 */
export const CONTAINER_LEASE_FILE = "/dev/.factory-lease.json";

interface LeaseFilePayload {
  version: 1;
  tokens: string[];
}

interface HeldRow {
  id: number;
  token: string | null;
  owner_pid: number;
  pid_ns: string | null;
  inheritable: number;
  min_cores: number | null;
  min_memory_mb: number | null;
  min_cpu_percent: number | null;
}

interface ChildRow {
  lease_id: number;
  child_pid: number;
  child_start_time: string | null;
}

/** Parses comma- or whitespace-separated lease tokens, deduplicated in order. */
export function parseLeaseTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    tokens.push(trimmed);
  }
  return tokens;
}

/** Deduplicates non-empty tokens while preserving order. */
export function mergeLeaseTokens(
  ...groups: readonly (readonly string[])[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    for (const raw of group) {
      const token = raw.trim();
      if (token === "" || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

/**
 * Reads outer lease tokens from a JSON lease file. Returns `[]` when the file
 * does not exist; throws loudly when the file exists but cannot be parsed or
 * has an invalid shape.
 */
export function readLeaseFileTokens(filePath: string): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (isENOENT(err)) return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `lease file ${filePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { tokens?: unknown }).tokens) ||
    !(parsed as { tokens: unknown[] }).tokens.every(
      (item) => typeof item === "string",
    )
  ) {
    throw new Error(
      `lease file ${filePath} must contain a string tokens array`,
    );
  }
  return mergeLeaseTokens((parsed as LeaseFilePayload).tokens);
}

/** Creates a unique temp path for an outer lease token file. */
export function createTempLeaseFilePath(): string {
  return path.join(nodeOs.tmpdir(), `factory-lease-${randomUUID()}.json`);
}

/** Writes outer lease tokens atomically to `filePath`. */
export function writeLeaseFile(
  filePath: string,
  tokens: readonly string[],
): void {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const payload: LeaseFilePayload = {
    version: 1,
    tokens: mergeLeaseTokens(tokens),
  };
  const tempPath = `${resolved}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, {
      mode: 0o644,
    });
    renameSyncWithRetry(tempPath, resolved);
  } catch (err) {
    try {
      removeFileSync(tempPath);
    } catch {
      // Best-effort cleanup of failed atomic temp write.
    }
    throw err;
  }
}

/** Removes a lease token file if present. */
export function removeLeaseFile(filePath: string): void {
  try {
    removeFileSync(filePath);
  } catch {
    // Best-effort cleanup on release/exit; stale files point to dead tokens.
  }
}

/**
 * Resolves all outer lease tokens visible to this caller: explicit options,
 * `FACTORY_LEASE_TOKEN`, explicit/env `FACTORY_LEASE_FILE`, and the default
 * container mount path `CONTAINER_LEASE_FILE`.
 */
export function resolveOuterLeaseTokens(options: {
  env?: NodeJS.ProcessEnv;
  outerTokens?: readonly string[];
  leaseFile?: string;
}): string[] {
  const env = options.env ?? process.env;
  const fromExplicit = options.outerTokens ?? [];
  const fromEnv = parseLeaseTokens(env[LEASE_TOKEN_ENV]);
  const candidateFiles = new Set<string>();
  const explicitFile = options.leaseFile?.trim();
  if (explicitFile) candidateFiles.add(explicitFile);
  const envFile = env[LEASE_FILE_ENV]?.trim();
  if (envFile) candidateFiles.add(envFile);
  candidateFiles.add(CONTAINER_LEASE_FILE);
  const fromFiles: string[] = [];
  for (const file of candidateFiles) {
    fromFiles.push(...readLeaseFileTokens(file));
  }
  return mergeLeaseTokens(fromExplicit, fromEnv, fromFiles);
}

/** Builds the environment variables exposing a lease lineage to children. */
export function leaseEnvFor(
  lineageTokens: readonly string[],
  leaseFile?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  const tokens = mergeLeaseTokens(lineageTokens);
  if (tokens.length > 0) env[LEASE_TOKEN_ENV] = tokens.join(",");
  if (leaseFile) env[LEASE_FILE_ENV] = leaseFile;
  return env;
}

function lineageAncestorPidSets(
  startPid: number,
  processLineage: NonNullable<LeaseOsProbes["processLineage"]>,
): { selfAndAncestors: Set<number>; strictAncestors: Set<number> } | undefined {
  const initialLineage = processLineage(startPid);
  if (initialLineage === undefined) return undefined;
  const selfAndAncestors = new Set<number>([startPid]);
  const strictAncestors = new Set<number>();
  const visited = new Set<number>([startPid]);
  let current = startPid;
  let lineage = initialLineage;
  for (;;) {
    const parent = lineage.ppid;
    if (parent <= 0 || visited.has(parent)) break;
    visited.add(parent);
    strictAncestors.add(parent);
    selfAndAncestors.add(parent);
    current = parent;
    const next = processLineage(current);
    if (next === undefined) break;
    lineage = next;
  }
  return { selfAndAncestors, strictAncestors };
}

/**
 * Walks the process table upward from `startPid`.
 *
 * `strictAncestors` excludes `startPid` so concurrent sibling `acquireLease`
 * calls in the same process never implicitly nest into each other.
 * `selfAndAncestors` includes `startPid` for matching exact bound child PIDs
 * recorded via `bindChild` (e.g. a shell/script that `exec`d the bound PID).
 */
export function ancestorPidSets(
  startPid: number,
  os: LeaseOsProbes,
): { selfAndAncestors: Set<number>; strictAncestors: Set<number> } {
  const selfAndAncestors = new Set<number>([startPid]);
  const strictAncestors = new Set<number>();
  const processLineage = os.processLineage;
  if (processLineage !== undefined) {
    const viaLineage = lineageAncestorPidSets(startPid, processLineage);
    if (viaLineage !== undefined) return viaLineage;
  }
  const table = os.processes?.();
  if (table === undefined) {
    return { selfAndAncestors, strictAncestors };
  }
  const ppidByPid = new Map<number, number>();
  for (const proc of table) {
    ppidByPid.set(proc.pid, proc.ppid);
  }
  let current = startPid;
  const visited = new Set<number>([startPid]);
  for (;;) {
    const parent = ppidByPid.get(current);
    if (parent === undefined || parent <= 0 || visited.has(parent)) break;
    visited.add(parent);
    strictAncestors.add(parent);
    selfAndAncestors.add(parent);
    current = parent;
  }
  return { selfAndAncestors, strictAncestors };
}

function isSamePidNamespace(
  rowPidNs: string | null,
  currentPidNs: string | undefined,
): boolean {
  if (rowPidNs === null || currentPidNs === undefined) return true;
  return rowPidNs === currentPidNs;
}

function matchesBoundChild(
  children: readonly ChildRow[],
  selfAndAncestors: ReadonlySet<number>,
  os: LeaseOsProbes,
): boolean {
  for (const child of children) {
    if (!selfAndAncestors.has(child.child_pid)) continue;
    if (child.child_start_time !== null) {
      const currentStart = os.processStartTime(child.child_pid);
      if (
        currentStart !== undefined &&
        currentStart !== child.child_start_time
      ) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function leaseCoversCaller(
  row: HeldRow,
  tokenSet: ReadonlySet<string>,
  strictAncestors: ReadonlySet<number>,
  selfAndAncestors: ReadonlySet<number>,
  currentPidNs: string | undefined,
  children: readonly ChildRow[],
  os: LeaseOsProbes,
): boolean {
  if (row.token !== null && tokenSet.has(row.token)) return true;
  if (!isSamePidNamespace(row.pid_ns, currentPidNs)) return false;
  if (row.inheritable === 1 && strictAncestors.has(row.owner_pid)) return true;
  return matchesBoundChild(children, selfAndAncestors, os);
}

function coveringAncestorSets(
  input: { startPid: number; os: LeaseOsProbes },
  heldRows: readonly HeldRow[],
  childRows: readonly ChildRow[],
): { selfAndAncestors: Set<number>; strictAncestors: Set<number> } {
  if (
    childRows.length === 0 &&
    !heldRows.some((row) => row.inheritable === 1)
  ) {
    return {
      selfAndAncestors: new Set<number>(),
      strictAncestors: new Set<number>(),
    };
  }
  return ancestorPidSets(input.startPid, input.os);
}

function coveringSemaphoresFor(
  db: Database,
  coveringLeaseIds: readonly number[],
): { coveredKeys: Set<string>; maxHeldTier: number | undefined } {
  const idSet = new Set(coveringLeaseIds);
  const semRows = db
    .query<
      {
        lease_id: number;
        scope: string;
        name: string;
        tier: number | null;
      },
      []
    >("SELECT lease_id, scope, name, tier FROM lease_semaphores")
    .all();
  const coveredKeys = new Set<string>();
  let maxHeldTier: number | undefined;
  for (const sem of semRows) {
    if (!idSet.has(sem.lease_id)) continue;
    coveredKeys.add(semaphoreKey(sem.scope, sem.name));
    if (
      sem.tier !== null &&
      (maxHeldTier === undefined || sem.tier > maxHeldTier)
    ) {
      maxHeldTier = sem.tier;
    }
  }
  return { coveredKeys, maxHeldTier };
}

/**
 * Finds live held outer leases covering this caller (after dead leases have
 * already been pruned inside the same transaction).
 */
export function findCoveringLeases(
  db: Database,
  input: {
    outerTokens: readonly string[];
    startPid: number;
    currentPidNs: string | undefined;
    os: LeaseOsProbes;
  },
): {
  coveringLeaseIds: number[];
  coveringTokens: string[];
  coveredKeys: Set<string>;
  maxHeldTier: number | undefined;
  coveringReserved: ReservedResources;
} {
  const emptyReserved = (): ReservedResources => ({
    cores: 0,
    memoryMb: 0,
    cpuPercent: 0,
  });
  const tokenSet = new Set(input.outerTokens);
  const heldRows = db
    .query<HeldRow, []>(
      `SELECT id, token, owner_pid, pid_ns, inheritable,
              min_cores, min_memory_mb, min_cpu_percent
         FROM leases
        WHERE state = 'held'
        ORDER BY id ASC`,
    )
    .all();
  if (heldRows.length === 0) {
    return {
      coveringLeaseIds: [],
      coveringTokens: [],
      coveredKeys: new Set(),
      maxHeldTier: undefined,
      coveringReserved: emptyReserved(),
    };
  }

  const childrenByLease = new Map<number, ChildRow[]>();
  const childRows = db
    .query<ChildRow, []>(
      `SELECT lease_id, child_pid, child_start_time
         FROM lease_children`,
    )
    .all();
  for (const row of childRows) {
    const list = childrenByLease.get(row.lease_id);
    if (list !== undefined) list.push(row);
    else childrenByLease.set(row.lease_id, [row]);
  }

  const { selfAndAncestors, strictAncestors } = coveringAncestorSets(
    input,
    heldRows,
    childRows,
  );

  const coveringLeaseIds: number[] = [];
  const coveringTokens: string[] = [];
  const coveringReserved = emptyReserved();
  for (const row of heldRows) {
    if (
      !leaseCoversCaller(
        row,
        tokenSet,
        strictAncestors,
        selfAndAncestors,
        input.currentPidNs,
        childrenByLease.get(row.id) ?? [],
        input.os,
      )
    ) {
      continue;
    }
    coveringLeaseIds.push(row.id);
    if (row.token !== null && row.token !== "") coveringTokens.push(row.token);
    coveringReserved.cores += row.min_cores ?? 0;
    coveringReserved.memoryMb += row.min_memory_mb ?? 0;
    coveringReserved.cpuPercent += row.min_cpu_percent ?? 0;
  }

  if (coveringLeaseIds.length === 0) {
    return {
      coveringLeaseIds: [],
      coveringTokens: [],
      coveredKeys: new Set(),
      maxHeldTier: undefined,
      coveringReserved,
    };
  }

  return {
    coveringLeaseIds,
    coveringTokens: mergeLeaseTokens(coveringTokens),
    ...coveringSemaphoresFor(db, coveringLeaseIds),
    coveringReserved,
  };
}
