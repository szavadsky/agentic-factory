/** Reads status.json through the published status schema, normalizing older snapshots. */

import path from "node:path";
import { statusSchema } from "../kernel/status-schema.js";
import type { StatusDocument } from "../kernel/status-types.js";
import { asRecordMap, readJsonFile } from "./read.js";

const TASK_GROUPS = [
  "open",
  "merged",
  "finished",
  "parked",
  "superseded",
  "cancelled",
] as const;

const RETIRED_STATUS_FIELDS = ["acceptedSyncDrops"] as const;
const RETIRED_OPEN_CONCERN_FIELDS = ["calibration"] as const;

interface StatusRead {
  status: StatusDocument | null;
  error?: string;
}

function normalizeTasks(value: unknown): unknown {
  const tasks = asRecordMap(value);
  if (tasks === undefined) return value;
  const normalized: Record<string, unknown> = { ...tasks };
  for (const group of TASK_GROUPS) {
    // Snapshots written before a task group existed omit it; treat it as empty.
    if (normalized[group] === undefined) normalized[group] = [];
  }
  return normalized;
}

function stripFields(value: unknown, fields: readonly string[]): unknown {
  const record = asRecordMap(value);
  if (record === undefined) return value;
  const normalized: Record<string, unknown> = { ...record };
  for (const field of fields) {
    delete normalized[field];
  }
  return normalized;
}

function normalizeOpenConcerns(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => stripFields(entry, RETIRED_OPEN_CONCERN_FIELDS));
}

function normalizeLeaseSemaphores(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  let changed = false;
  const entries = value.map((entry) => {
    if (Array.isArray(entry)) return entry;
    const semaphore = asRecordMap(entry);
    if (
      semaphore === undefined ||
      (Object.prototype.hasOwnProperty.call(semaphore, "tier") &&
        semaphore.tier !== undefined)
    ) {
      return entry;
    }
    changed = true;
    return { ...semaphore, tier: 0 };
  });
  return changed ? entries : value;
}

function normalizeLeaseEntries(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  let changed = false;
  const entries = value.map((entry) => {
    if (Array.isArray(entry)) return entry;
    const lease = asRecordMap(entry);
    if (
      lease === undefined ||
      !Object.prototype.hasOwnProperty.call(lease, "semaphores")
    ) {
      return entry;
    }
    const semaphores = normalizeLeaseSemaphores(lease.semaphores);
    if (semaphores === lease.semaphores) return entry;
    changed = true;
    return { ...lease, semaphores };
  });
  return changed ? entries : value;
}

function normalizeLeases(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  const leases = asRecordMap(value);
  if (leases === undefined) return value;

  let normalized: Record<string, unknown> | undefined;
  for (const field of ["holds", "waiting"] as const) {
    if (!Object.prototype.hasOwnProperty.call(leases, field)) continue;
    const entries = normalizeLeaseEntries(leases[field]);
    if (entries === leases[field]) continue;
    if (normalized === undefined) normalized = { ...leases };
    normalized[field] = entries;
  }
  return normalized === undefined ? value : normalized;
}

function normalizeStatus(value: unknown): unknown {
  const record = asRecordMap(value);
  if (record === undefined) return value;
  return {
    ...(stripFields(record, RETIRED_STATUS_FIELDS) as Record<string, unknown>),
    tasks: normalizeTasks(record.tasks),
    openConcerns: normalizeOpenConcerns(record.openConcerns),
    ...(Object.prototype.hasOwnProperty.call(record, "leases")
      ? { leases: normalizeLeases(record.leases) }
      : {}),
  };
}

function issueMessage(issue: { path: PropertyKey[]; message: string }): string {
  const at = issue.path.map(String).join(".");
  return at === "" ? issue.message : `${at}: ${issue.message}`;
}

/** Reads status.json without throwing; absence, malformed JSON or wrong shape is an error string. */
export function readStatusDocument(goalDir: string): StatusRead {
  const parsed = readJsonFile(path.join(goalDir, "status.json"));
  if (parsed.missing) {
    return { status: null, error: "status.json has not been written yet" };
  }
  if (parsed.error !== undefined) {
    return { status: null, error: `status.json: ${parsed.error}` };
  }
  const result = statusSchema.safeParse(normalizeStatus(parsed.value));
  if (!result.success) {
    const details = result.error.issues.map(issueMessage).join("; ");
    return { status: null, error: `status.json: ${details}` };
  }
  return { status: result.data };
}
