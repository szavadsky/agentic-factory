/** The record area: record directory names, sealing and the append-only stream. */

import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { isENOENT } from "../../core/fs.js";
import { isJsonObject } from "../../core/json.js";
import { FILE_READ_CONCURRENCY, mapBounded } from "../../core/concurrency.js";
import { reportSlow } from "../../core/progress.js";
import { writeYamlAtomic } from "../../core/records/io.js";
import { readCause } from "../cause.js";
import { legacyFyiConcernIndexes } from "../legacy-outcome.js";
import { hostOs } from "../../core/os/index.js";
import { currentLaunchId } from "../../core/seam-marker.js";
import { keepsTestRuntimes } from "../test-runtimes.js";
import type {
  RecordDir,
  RecordOwner,
  RecordedOutcome,
  RecordEnd,
  RecordStart,
  RecordStore,
  StepRecord,
  TurnRecord,
} from "../types.js";
import { migrateStallRoutes } from "../types/outcome.js";
import { FolderStoreCore } from "./folder-core.js";
import {
  commitRecordEnd,
  declaredOutcomeFile,
  LEGACY_OUTCOME,
  readOptionalYaml,
  recordCacheKey,
  sealedRecords,
  sealRecord,
  unsealRecord,
} from "./record-commit.js";
import { readRecordEnd, reportDuplicateSeqs } from "./record-identity.js";

export { sealRecord, unsealRecord };

const RECORD_DIR = /^(\d{5})-/;
const RECORD_DIR_ITERATION = /^\d+-i(\d+)-/;

/**
 * Agent-written object arrays may be truncated mid-stream (see readRecordDir):
 * keep protocol-shaped entries only, so a partially written outcome degrades
 * instead of crashing derive. Unsealed records are re-read fresh, so the
 * complete write heals the derivation on the next pass.
 */
function sanitizeEntries(
  value: unknown,
  isEntry: (entry: Record<string, unknown>) => boolean,
): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is Record<string, unknown> =>
      isJsonObject(entry) && isEntry(entry),
  );
}

function hasNonEmptyString(
  entry: Record<string, unknown>,
  key: string,
): boolean {
  return typeof entry[key] === "string" && entry[key] !== "";
}

/**
 * One record's stored outcome, read for the kernel: missing arrays defaulted
 * and every concern given its kernel id `<recordId>#<n>`. The id is assigned
 * here, at ingest, and always overwrites anything the agent wrote: the record
 * directory names the record, and the concern's position in it is stable.
 */
function normalizeOutcome(raw: unknown, recordId: string): RecordedOutcome {
  if (!isJsonObject(raw)) {
    return {
      status: "failed",
      summary: "Invalid outcome: not an object",
      concerns: [],
      forward: [],
    };
  }

  // Old outcomes spell the retired park action `continue`; read it as the
  // current `replace`, exactly as outcome ingest does.
  const outcome = {
    ...(migrateStallRoutes(raw) as Record<string, unknown>),
  } as any;
  const legacyFyi = legacyFyiConcernIndexes(raw);

  // Normalize
  outcome.remarkables = Array.isArray(outcome.remarkables)
    ? outcome.remarkables.filter(
        (entry: unknown): entry is string =>
          typeof entry === "string" && entry.length > 0,
      )
    : [];
  const concerns: unknown[] = Array.isArray(outcome.concerns)
    ? outcome.concerns
    : [];
  outcome.concerns = concerns.map((concern, index) => {
    const {
      calibration: _dropped,
      open,
      ...rest
    } = isJsonObject(concern) ? concern : {};
    const forceClosed = legacyFyi.has(index) || open === false;
    return {
      ...rest,
      ...(forceClosed ? { open: false } : {}),
      id: `${recordId}#${index + 1}`,
    };
  });
  outcome.forward = Array.isArray(outcome.forward) ? outcome.forward : [];
  if (outcome.debtClosed !== undefined)
    outcome.debtClosed = sanitizeEntries(
      outcome.debtClosed,
      (entry) =>
        hasNonEmptyString(entry, "id") && typeof entry.reason === "string",
    );
  if (outcome.steerAnswers !== undefined)
    outcome.steerAnswers = sanitizeEntries(
      outcome.steerAnswers,
      (entry) =>
        hasNonEmptyString(entry, "steer") && typeof entry.answer === "string",
    );
  if (outcome.replies !== undefined)
    outcome.replies = sanitizeEntries(
      outcome.replies,
      (entry) =>
        typeof entry.finding === "number" &&
        Number.isInteger(entry.finding) &&
        (entry.finding as number) > 0 &&
        typeof entry.reply === "string",
    );
  if (outcome.ending === undefined) {
    outcome.status =
      typeof outcome.status === "string" ? outcome.status : "failed";
  }
  outcome.summary =
    typeof outcome.summary === "string"
      ? outcome.summary
      : "Missing or invalid summary";

  return outcome;
}

/**
 * The owner stamp written for records from this process: which launch, pid and
 * host wrote them. It is provenance only; no liveness is derived from it.
 */
function currentRecordOwner(): RecordOwner {
  const osDriver = hostOs();
  const bootId = osDriver.bootId();
  const processStartTime = osDriver.processStartTime(process.pid);
  return {
    launchId: currentLaunchId(),
    pid: process.pid,
    host: nodeOs.hostname(),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(processStartTime !== undefined ? { processStartTime } : {}),
  };
}

/** One record directory's name: `NNNNN-i<iteration>[-<slug>]-<step>-r<round>`. */
export function recordDirName(seq: number, meta: RecordStart): string {
  const slug = meta.slug ? `-${meta.slug}` : "";
  return `${String(seq).padStart(5, "0")}-i${meta.iteration}${slug}-${meta.step}-r${meta.round}`;
}

/** One record's goal-relative directory. */
export function recordPath(record: StepRecord): string {
  return `records/${recordDirName(record.seq, record)}`;
}

/** Where a record's new outcome is written: the declared path, else `outcome/<step>.yaml`. */
function outcomeRelPath(
  meta: Pick<RecordStart, "step" | "outcomePath">,
): string {
  return meta.outcomePath ?? path.join("outcome", `${meta.step}.yaml`);
}

/**
 * The outcome file a record directory holds: the new path when it exists,
 * else the legacy `outcome.yaml`; the new path when neither does.
 */
function outcomeFileIn(
  dir: string,
  meta: Pick<RecordStart, "step" | "outcomePath">,
): string {
  const current = path.join(dir, outcomeRelPath(meta));
  if (fs.existsSync(current)) return current;
  const legacy = path.join(dir, LEGACY_OUTCOME);
  return fs.existsSync(legacy) ? legacy : current;
}

/**
 * The record directory an outcome file belongs to, whatever its layout: the
 * file's own directory (legacy) or a declared path below it. Undefined when
 * no `started.yaml` sits above the file within the record, walking up to the
 * records root (filesystem root as backstop).
 */
export function outcomeRecordDir(file: string): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, "started.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Merge a record's started and ended halves. A dropped session is deleted
 * outright rather than left behind from the started half.
 */
function mergeRecord(
  started: StepRecord,
  ended: RecordEnd & { endedAt?: string },
): StepRecord {
  const record: StepRecord = { ...started, ...ended };
  if (ended.sessionDropped === true) delete record.session;
  return record;
}

/**
 * One record directory's record; null when the directory is not a record.
 * `sealed` means `end.yaml` committed: the parse is safe to keep.
 */
async function readRecordDir(
  dir: string,
  name: string,
): Promise<{ record: StepRecord; sealed: boolean } | null> {
  const started = await readOptionalYaml(path.join(dir, "started.yaml"));
  if (!isJsonObject(started) || typeof started.seq !== "number") return null;
  // end.yaml is script-written; the outcome file is agent-written and may be
  // truncated or malformed — the turn's repair flow owns that, not rehydration.
  const end = await readOptionalYaml(path.join(dir, "end.yaml"));
  const delivered = await readOptionalYaml(
    outcomeFileIn(dir, started as unknown as StepRecord),
  );
  const ended = readRecordEnd(dir, end);
  const record = mergeRecord(started as unknown as StepRecord, ended);
  // Old records store a message; this is the one ingest point that turns it
  // into a typed cause. A typed cause passes through unchanged.
  const cause = readCause(ended.cause);
  if (cause !== undefined) record.cause = cause;
  // Script steps carry their outcome in end.yaml; an agent's own
  // the outcome file wins when both exist.
  const stored = delivered ?? record.outcome;
  if (stored !== undefined) {
    record.outcome = normalizeOutcome(stored, name);
  }
  return {
    record,
    sealed: isJsonObject(end) && typeof end.endedAt === "string",
  };
}

export class FolderRecordStore extends FolderStoreCore {
  protected recordArea(): RecordStore {
    return {
      dir: (record) => this.recordDirOf(record),
      file: (record, name) =>
        name === LEGACY_OUTCOME
          ? outcomeFileIn(this.recordDirOf(record), record)
          : path.join(this.recordDirOf(record), name),
      checksLog: (record) => this.recordDirOf(record),
      dirs: () => this.recordDirs(),
      list: () => this.listRecords(),
      start: (meta) => this.startRecord(meta),
      append: (meta, end) => this.appendRecord(meta, end),
      close: (name, end) => this.closeRecord(name, end),
      latestForStep: (step) => this.latestForStep(step),
      maxIteration: () => this.maxIteration(),
      seal: async (name) => {
        const dir = this.resolveRecordDir(name);
        const cached = sealedRecords.get(recordCacheKey(dir));
        const startedPath =
          cached !== undefined
            ? (cached as { outcomePath?: unknown }).outcomePath
            : undefined;
        const declared =
          cached !== undefined
            ? typeof startedPath === "string"
              ? path.join(dir, startedPath)
              : undefined
            : await declaredOutcomeFile(dir);
        await sealRecord(dir, declared);
      },
    };
  }

  protected recordDirOf(record: StepRecord): string {
    return this.resolveRecordDir(recordDirName(record.seq, record));
  }

  private resolveRecordDir(name: string): string {
    const primary = path.join(this.recordsDir, name);
    if (fs.existsSync(primary)) return primary;
    const legacy = path.join(this.goalDir, "records", name);
    return path.resolve(legacy) !== path.resolve(primary) &&
      fs.existsSync(legacy)
      ? legacy
      : primary;
  }

  /** Reads `this.recordsDir` and any distinct unmigrated `<goalDir>/records` root. */
  private async readRecordRoots(): Promise<
    { dir: string; entries: fs.Dirent[] }[]
  > {
    const roots: { dir: string; entries: fs.Dirent[] }[] = [];
    const candidates = [this.recordsDir];
    const legacy = path.join(this.goalDir, "records");
    if (path.resolve(legacy) !== path.resolve(this.recordsDir)) {
      candidates.push(legacy);
    }
    for (const candidate of candidates) {
      try {
        roots.push({
          dir: candidate,
          entries: await fs.promises.readdir(candidate, {
            withFileTypes: true,
          }),
        });
      } catch (err) {
        if (!isENOENT(err)) throw err;
      }
    }
    return roots;
  }

  private async recordDirs(): Promise<RecordDir[]> {
    const byName = new Map<string, RecordDir>();
    for (const root of await this.readRecordRoots()) {
      for (const entry of root.entries) {
        if (!entry.isDirectory() || byName.has(entry.name)) continue;
        const dir = path.join(root.dir, entry.name);
        byName.set(entry.name, {
          name: entry.name,
          path: dir,
          started: fs.existsSync(path.join(dir, "started.yaml")),
          ended: fs.existsSync(path.join(dir, "end.yaml")),
        });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private async closeRecord(name: string, end: RecordEnd): Promise<void> {
    const dir = this.resolveRecordDir(name);
    await commitRecordEnd(dir, end, {
      writeOutcomeFile: false,
      filterChecks: false,
    });
    await this.persist();
  }

  private async nextSeq(): Promise<number> {
    let max = 0;
    for (const root of await this.readRecordRoots()) {
      for (const entry of root.entries) {
        if (!entry.isDirectory()) continue;
        const match = RECORD_DIR.exec(entry.name);
        if (match?.[1]) max = Math.max(max, Number(match[1]));
      }
    }
    return max;
  }

  async startRecord(meta: RecordStart): Promise<TurnRecord> {
    await fs.promises.mkdir(this.recordsDir, { recursive: true });
    const { dir, started } = await this.seqLock.runExclusive(async () => {
      const seq = (await this.nextSeq()) + 1;
      const record: StepRecord = {
        ...meta,
        owner: meta.owner ?? currentRecordOwner(),
        seq,
        startedAt: meta.startedAt ?? new Date().toISOString(),
      };
      const recordDir = path.join(this.recordsDir, recordDirName(seq, meta));
      await fs.promises.mkdir(recordDir, { recursive: true });
      await writeYamlAtomic(path.join(recordDir, "started.yaml"), record);
      return { dir: recordDir, started: record };
    });
    await this.persist();
    const outcomePath = path.join(dir, outcomeRelPath(started));
    await fs.promises.mkdir(path.dirname(outcomePath), { recursive: true });
    return {
      dir,
      meta: started,
      outcomePath,
      finish: async (end) => {
        const ended = await commitRecordEnd(dir, end, {
          outcomePath,
          writeOutcomeFile: true,
          filterChecks: !keepsTestRuntimes(started.step),
        });
        await this.persist();
        return mergeRecord(started, ended);
      },
    };
  }

  async appendRecord(meta: RecordStart, end: RecordEnd): Promise<StepRecord> {
    const turn = await this.startRecord(meta);
    return turn.finish(end);
  }

  async listRecords(): Promise<StepRecord[]> {
    const found = new Map<string, string>();
    for (const root of await this.readRecordRoots()) {
      for (const entry of root.entries) {
        if (entry.isDirectory() && !found.has(entry.name))
          found.set(entry.name, path.join(root.dir, entry.name));
      }
    }
    const dirs = new Map<StepRecord, string>();
    let read = 0;
    const load = async ([name, dir]: [string, string]) => {
      const key = recordCacheKey(dir);
      let record = sealedRecords.get(key);
      if (!record) {
        const loaded = await readRecordDir(dir, name);
        record = loaded?.record;
        if (loaded?.sealed) sealedRecords.set(key, loaded.record);
      }
      if (record) dirs.set(record, name);
      read++;
      return record;
    };
    const records = await reportSlow(
      "[factory] record walk",
      () => mapBounded([...found], FILE_READ_CONCURRENCY, load),
      {
        position: () => `${read}/${found.size} record dirs`,
        quietUnderMs: 5_000,
      },
    );
    const sorted = records
      .filter((record) => record !== undefined)
      .sort((a, b) => a.seq - b.seq);
    reportDuplicateSeqs(
      sorted,
      (twin) => dirs.get(twin) ?? recordDirName(twin.seq, twin),
    );
    return sorted;
  }

  async latestForStep(step: string): Promise<StepRecord | undefined> {
    const escaped = step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`-${escaped}-r\\d+$`);
    const candidates: { seq: number; dir: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const root of await this.readRecordRoots()) {
      for (const entry of root.entries) {
        if (!entry.isDirectory() || seen.has(entry.name)) continue;
        if (!pattern.test(entry.name)) continue;
        seen.add(entry.name);
        const seq = Number(entry.name.slice(0, entry.name.indexOf("-")));
        if (Number.isFinite(seq))
          candidates.push({
            seq,
            dir: path.join(root.dir, entry.name),
            name: entry.name,
          });
      }
    }
    candidates.sort((a, b) => b.seq - a.seq || b.name.localeCompare(a.name));
    for (const candidate of candidates) {
      const key = recordCacheKey(candidate.dir);
      const cached = sealedRecords.get(key);
      if (cached) return cached;
      const loaded = await readRecordDir(candidate.dir, candidate.name);
      if (loaded === null) continue;
      if (loaded.sealed) sealedRecords.set(key, loaded.record);
      return loaded.record;
    }
    return undefined;
  }

  async maxIteration(): Promise<number> {
    let max = 0;
    const seen = new Set<string>();
    for (const root of await this.readRecordRoots()) {
      for (const entry of root.entries) {
        if (!entry.isDirectory() || seen.has(entry.name)) continue;
        seen.add(entry.name);
        if (/-task-quarantine-r\d+$/.test(entry.name)) continue;
        const match = RECORD_DIR_ITERATION.exec(entry.name);
        if (match) max = Math.max(max, Number(match[1]));
      }
    }
    return max;
  }
}
