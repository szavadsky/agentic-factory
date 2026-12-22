/**
 * Launch-time cleanup of the global acpx session store (`~/.acpx/sessions`).
 * Removes stale records together with their stream, segment and lock
 * companions and leftover atomic-write temp dirs, while never touching live
 * sessions or unrelated acpx state (`queues`, config).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isENOENT } from "../../core/fs.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import { errorMessage } from "../../core/text.js";
import type {
  AcpxSessionRetentionOptions,
  AcpxSessionRetentionResult,
} from "./retention-types.js";

export type {
  AcpxSessionRetentionOptions,
  AcpxSessionRetentionResult,
} from "./retention-types.js";

/** Default age past which acpx session artifacts are pruned at launch. */
export const DEFAULT_ACPX_SESSION_RETENTION_HOURS = 48;

const HOUR_MS = 60 * 60 * 1_000;
const TEMP_ENTRY_PREFIX = "acpx-write-";
const MAX_REPORTED_FAILURES = 5;
/** Record fields that can carry the last activity time; the newest wins. */
const RECORD_TIME_FIELDS = [
  "closed_at",
  "last_used_at",
  "last_prompt_at",
  "updated_at",
  "agent_started_at",
  "created_at",
] as const;

/** The user's acpx home: HOME/USERPROFILE take precedence over the OS lookup. */
export function acpxHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return homeDir || env.HOME || env.USERPROFILE || os.homedir();
}

/** The global acpx sessions directory, `~/.acpx/sessions` by default. */
export function acpxSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(acpxHomeDir(env, homeDir), ".acpx", "sessions");
}

interface EntryInfo {
  name: string;
  path: string;
  mtimeMs: number;
  size: number;
  isFile: boolean;
  isDir: boolean;
}

interface SessionGroup {
  prefix: string;
  record?: EntryInfo;
  companions: EntryInfo[];
}

interface Scan {
  groups: SessionGroup[];
  tempEntries: EntryInfo[];
}

interface CleanupContext {
  cutoffMs: number;
  retentionHours: number;
  sessionsDir: string;
  isProcessAlive: (pid: number) => boolean;
  result: AcpxSessionRetentionResult;
  fail: (file: string, err: unknown) => void;
}

type EntryKind =
  { kind: "record"; prefix: string } | { kind: "companion"; prefix: string };

function companionPrefix(name: string): string | undefined {
  let prefix: string | undefined;
  if (name.endsWith(".stream.lock.guard")) {
    prefix = name.slice(0, -".stream.lock.guard".length);
  } else if (name.endsWith(".stream.lock")) {
    prefix = name.slice(0, -".stream.lock".length);
  } else if (name.endsWith(".stream.ndjson")) {
    prefix = name.slice(0, -".stream.ndjson".length);
  } else {
    const segment = /^(.*)\.stream\.\d+\.ndjson$/.exec(name);
    prefix = segment?.[1];
  }
  return prefix && prefix.length > 0 ? prefix : undefined;
}

function recordActivityMs(record: Record<string, unknown>): number | undefined {
  let newest: number | undefined;
  for (const field of RECORD_TIME_FIELDS) {
    const value = record[field];
    if (typeof value !== "string" || value.trim() === "") continue;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) continue;
    newest = newest === undefined ? parsed : Math.max(newest, parsed);
  }
  return newest;
}

function recordPid(record: Record<string, unknown>): number | undefined {
  const pid = record.pid;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1
    ? pid
    : undefined;
}

function recordIsActive(
  record: Record<string, unknown>,
  isProcessAlive: (pid: number) => boolean,
): boolean {
  if (record.closed === true) return false;
  const pid = recordPid(record);
  return pid !== undefined && isProcessAlive(pid);
}

/** Whether a lock payload names a live process. */
function lockPid(raw: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return recordPid(parsed as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function emptyResult(cutoffMs: number): AcpxSessionRetentionResult {
  return {
    cutoffMs,
    removedRecords: 0,
    removedCompanionFiles: 0,
    removedTempEntries: 0,
    preservedActiveSessions: 0,
    preservedRecentSessions: 0,
    bytesFreed: 0,
    failures: [],
  };
}

/** Size and newest mtime of a temp entry (one level deep for its record file). */
async function tempEntryAge(
  entry: EntryInfo,
  fail: (file: string, err: unknown) => void,
): Promise<{ mtimeMs: number; bytes: number } | undefined> {
  if (!entry.isDir) return { mtimeMs: entry.mtimeMs, bytes: entry.size };
  let newest = entry.mtimeMs;
  let bytes = 0;
  let children: string[];
  try {
    children = await fs.promises.readdir(entry.path);
  } catch (err) {
    if (isENOENT(err)) return undefined;
    fail(entry.path, err);
    return undefined;
  }
  for (const child of children) {
    const childPath = path.join(entry.path, child);
    try {
      const stat = await fs.promises.lstat(childPath);
      if (stat.isSymbolicLink()) continue;
      newest = Math.max(newest, stat.mtimeMs);
      if (stat.isFile()) bytes += stat.size;
    } catch (err) {
      if (isENOENT(err)) continue;
      fail(childPath, err);
    }
  }
  return { mtimeMs: newest, bytes };
}

async function entryInfo(
  file: string,
  name: string,
  fail: (file: string, err: unknown) => void,
): Promise<EntryInfo | undefined> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch (err) {
    if (!isENOENT(err)) fail(file, err);
    return undefined;
  }
  if (stat.isSymbolicLink()) return undefined;
  return {
    name,
    path: file,
    mtimeMs: stat.mtimeMs,
    size: stat.isFile() ? stat.size : 0,
    isFile: stat.isFile(),
    isDir: stat.isDirectory(),
  };
}

function classifyEntry(info: EntryInfo): EntryKind | undefined {
  if (info.isFile && info.name.endsWith(".json")) {
    if (info.name === "index.json") return undefined;
    const prefix = info.name.slice(0, -".json".length);
    return prefix.length > 0 ? { kind: "record", prefix } : undefined;
  }
  if (!info.isFile) return undefined;
  const prefix = companionPrefix(info.name);
  return prefix !== undefined ? { kind: "companion", prefix } : undefined;
}

function groupFor(
  groups: Map<string, SessionGroup>,
  prefix: string,
): SessionGroup {
  let group = groups.get(prefix);
  if (group === undefined) {
    group = { prefix, companions: [] };
    groups.set(prefix, group);
  }
  return group;
}

async function scanSessionsDir(
  sessionsDir: string,
  fail: (file: string, err: unknown) => void,
): Promise<Scan | undefined> {
  let names: fs.Dirent[];
  try {
    names = await fs.promises.readdir(sessionsDir, { withFileTypes: true });
  } catch (err) {
    if (!isENOENT(err)) fail(sessionsDir, err);
    return undefined;
  }
  const groups = new Map<string, SessionGroup>();
  const tempEntries: EntryInfo[] = [];
  for (const dirent of names) {
    if (dirent.name.startsWith(".")) continue;
    const file = path.join(sessionsDir, dirent.name);
    const info = await entryInfo(file, dirent.name, fail);
    if (info === undefined) continue;
    if (dirent.name.startsWith(TEMP_ENTRY_PREFIX)) {
      if (info.isDir || info.isFile) tempEntries.push(info);
      continue;
    }
    const entry = classifyEntry(info);
    if (entry === undefined) continue;
    const group = groupFor(groups, entry.prefix);
    if (entry.kind === "record") group.record = info;
    else group.companions.push(info);
  }
  return { groups: [...groups.values()], tempEntries };
}

async function readRecord(
  entry: EntryInfo | undefined,
  ctx: CleanupContext,
): Promise<{ value?: Record<string, unknown>; unreadable: boolean }> {
  if (entry === undefined) return { unreadable: false };
  try {
    const parsed: unknown = JSON.parse(
      await fs.promises.readFile(entry.path, "utf8"),
    );
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return { value: parsed as Record<string, unknown>, unreadable: false };
    }
    return { unreadable: false };
  } catch (err) {
    if (isENOENT(err) || err instanceof SyntaxError) {
      return { unreadable: false };
    }
    ctx.fail(entry.path, err);
    return { unreadable: true };
  }
}

function isLockName(name: string): boolean {
  return name.endsWith(".stream.lock") || name.endsWith(".stream.lock.guard");
}

async function lockIsLive(
  companion: EntryInfo,
  ctx: CleanupContext,
): Promise<boolean> {
  if (!isLockName(companion.name)) return false;
  let raw: string;
  try {
    raw = await fs.promises.readFile(companion.path, "utf8");
  } catch (err) {
    if (isENOENT(err)) return false;
    // An unreadable lock cannot prove the session dead: keep it.
    ctx.fail(companion.path, err);
    return true;
  }
  const pid = lockPid(raw);
  return pid !== undefined && ctx.isProcessAlive(pid);
}

async function hasLiveLock(
  companions: readonly EntryInfo[],
  ctx: CleanupContext,
): Promise<boolean> {
  for (const companion of companions) {
    if (await lockIsLive(companion, ctx)) return true;
  }
  return false;
}

async function unlinkStale(
  info: EntryInfo,
  kind: "record" | "companion",
  ctx: CleanupContext,
): Promise<void> {
  try {
    await fs.promises.unlink(info.path);
  } catch (err) {
    if (isENOENT(err)) return;
    ctx.fail(info.path, err);
    return;
  }
  if (kind === "record") ctx.result.removedRecords += 1;
  else ctx.result.removedCompanionFiles += 1;
  ctx.result.bytesFreed += info.size;
}

function newestMtime(entries: readonly EntryInfo[]): number {
  let newest = -Infinity;
  for (const entry of entries) {
    if (entry.mtimeMs > newest) newest = entry.mtimeMs;
  }
  return newest;
}

async function pruneSessionGroup(
  group: SessionGroup,
  ctx: CleanupContext,
): Promise<void> {
  const all = group.record
    ? [group.record, ...group.companions]
    : group.companions;
  if (all.length === 0) return;
  if (newestMtime(all) >= ctx.cutoffMs) {
    if (group.record !== undefined) ctx.result.preservedRecentSessions += 1;
    return;
  }
  const record = await readRecord(group.record, ctx);
  if (record.unreadable) return;
  if (record.value !== undefined) {
    const activity = recordActivityMs(record.value);
    if (activity !== undefined && activity >= ctx.cutoffMs) {
      ctx.result.preservedRecentSessions += 1;
      return;
    }
    if (recordIsActive(record.value, ctx.isProcessAlive)) {
      ctx.result.preservedActiveSessions += 1;
      return;
    }
  }
  if (await hasLiveLock(group.companions, ctx)) {
    ctx.result.preservedActiveSessions += 1;
    return;
  }
  if (group.record !== undefined) {
    await unlinkStale(group.record, "record", ctx);
  }
  for (const companion of group.companions) {
    await unlinkStale(companion, "companion", ctx);
  }
}

async function pruneTempEntry(
  temp: EntryInfo,
  ctx: CleanupContext,
): Promise<void> {
  const age = await tempEntryAge(temp, ctx.fail);
  if (age === undefined || age.mtimeMs >= ctx.cutoffMs) return;
  try {
    if (temp.isDir) {
      await fs.promises.rm(temp.path, { recursive: true, force: true });
    } else {
      await fs.promises.unlink(temp.path);
    }
  } catch (err) {
    if (isENOENT(err)) return;
    ctx.fail(temp.path, err);
    return;
  }
  ctx.result.removedTempEntries += 1;
  ctx.result.bytesFreed += age.bytes;
}

function logSummary(ctx: CleanupContext): void {
  const { result } = ctx;
  if (
    result.removedRecords === 0 &&
    result.removedCompanionFiles === 0 &&
    result.removedTempEntries === 0
  ) {
    return;
  }
  const tempLabel =
    result.removedTempEntries === 1 ? "temp entry" : "temp entries";
  logger.info(
    `[factory] acpx session cleanup: removed ${result.removedRecords} record(s), ${result.removedCompanionFiles} companion file(s), ${result.removedTempEntries} ${tempLabel} older than ${ctx.retentionHours}h (${formatBytes(result.bytesFreed)} freed) in ${ctx.sessionsDir}`,
  );
}

function warnFailures(
  result: AcpxSessionRetentionResult,
  sessionsDir: string,
): void {
  if (result.failures.length === 0) return;
  const shown = result.failures.slice(0, MAX_REPORTED_FAILURES).join("; ");
  const remaining = result.failures.length - MAX_REPORTED_FAILURES;
  const more = remaining > 0 ? `; +${remaining} more` : "";
  logger.warn(
    `[factory] acpx session cleanup: ${result.failures.length} failure(s) in ${sessionsDir}: ${shown}${more}`,
  );
}

/**
 * Prunes old artifacts in the global acpx session store. The store is optional
 * (absent is a no-op), and every per-entry failure is collected and logged as
 * a warning instead of throwing, so a launch is never blocked by cleanup.
 */
export async function pruneAcpxSessions(
  options: AcpxSessionRetentionOptions,
): Promise<AcpxSessionRetentionResult> {
  if (!Number.isFinite(options.retentionHours) || options.retentionHours <= 0) {
    throw new RangeError(
      `acpx session retention must be a positive number of hours, got ${String(options.retentionHours)}`,
    );
  }
  const nowMs = options.now ?? Date.now();
  const cutoffMs = nowMs - options.retentionHours * HOUR_MS;
  const result = emptyResult(cutoffMs);
  const sessionsDir =
    options.sessionsDir ?? acpxSessionsDir(process.env, options.homeDir);
  const fail = (file: string, err: unknown): void => {
    result.failures.push(`${file}: ${errorMessage(err)}`);
  };
  const ctx: CleanupContext = {
    cutoffMs,
    retentionHours: options.retentionHours,
    sessionsDir,
    isProcessAlive:
      options.isProcessAlive ?? ((pid: number) => hostOs().isProcessAlive(pid)),
    result,
    fail,
  };
  const scan = await scanSessionsDir(sessionsDir, fail);
  if (scan === undefined) {
    warnFailures(result, sessionsDir);
    return result;
  }
  for (const group of scan.groups) await pruneSessionGroup(group, ctx);
  for (const temp of scan.tempEntries) await pruneTempEntry(temp, ctx);
  logSummary(ctx);
  warnFailures(result, sessionsDir);
  return result;
}
