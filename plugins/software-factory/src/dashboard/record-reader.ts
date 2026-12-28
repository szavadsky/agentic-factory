/** Read-only reader for the goal's append-only record directories. */

import fs from "node:fs";
import path from "node:path";
import {
  asBoolean,
  asNumber,
  asRecordMap,
  asString,
  asStringArray,
  listDir,
  readYamlFile,
} from "./read.js";
import { transcriptIdForPath } from "./transcript-paths.js";
import type {
  RecordConcern,
  RecordEnding,
  RecordModel,
  RecordOutcome,
  RecordSession,
  RecordUsage,
  RecordView,
  TaskRecordSummary,
} from "./view-types.js";

const RECORD_DIR = /^\d{5}-/;
const RECORD_ITERATION = /^\d+-i(\d+)-/;

function readModel(value: unknown): RecordModel | undefined {
  const record = asRecordMap(value);
  const id = asString(record?.id);
  if (!record || !id) return undefined;
  const effort = asString(record.effort);
  return effort === undefined ? { id } : { id, effort };
}

function readUsage(value: unknown): RecordUsage | undefined {
  const record = asRecordMap(value);
  if (!record) return undefined;
  const count = (key: string) => asNumber(record[key]) ?? 0;
  const usage: RecordUsage = {
    in: count("in"),
    cacheRead: count("cacheRead"),
    cacheWrite5m: count("cacheWrite5m"),
    cacheWrite1h: count("cacheWrite1h"),
    out: count("out"),
    reasoningOut: count("reasoningOut"),
  };
  for (const key of ["costUsd", "listCostUsd", "harnessCostUsd"] as const) {
    const amount = asNumber(record[key]);
    if (amount !== undefined) usage[key] = amount;
  }
  return usage;
}

function readRecordSession(value: unknown): RecordSession | undefined {
  const record = asRecordMap(value);
  if (!record) return undefined;
  return {
    harness: asString(record.harness),
    id: asString(record.id),
    cwd: asString(record.cwd),
    retentionTier: asString(record.retentionTier),
    compacted: asBoolean(record.compacted),
    contextTokens: asNumber(record.contextTokens),
    model: readModel(record.model),
  };
}

function readEdits(
  value: unknown,
): { files: number; added: number; removed: number } | undefined {
  const record = asRecordMap(value);
  if (!record) return undefined;
  return {
    files: asNumber(record.files) ?? 0,
    added: asNumber(record.added) ?? 0,
    removed: asNumber(record.removed) ?? 0,
  };
}

function readConcerns(value: unknown, recordId: string): RecordConcern[] {
  if (!Array.isArray(value)) return [];
  const concerns: RecordConcern[] = [];
  for (const [index, entry] of value.entries()) {
    const record = asRecordMap(entry);
    const text = asString(record?.text);
    if (!record || !text) continue;
    const evidence = asString(record.evidence);
    concerns.push({
      id: asString(record.id) ?? `${recordId}#${index + 1}`,
      kind: asString(record.kind) ?? "risk",
      text,
      ...(evidence === undefined ? {} : { evidence }),
    });
  }
  return concerns;
}

function readEnding(value: unknown): RecordEnding | undefined {
  const record = asRecordMap(value);
  const ending = asString(record?.ending);
  if (record === undefined || ending === undefined) return undefined;
  const parsed: RecordEnding = { ending };
  for (const key of ["upscope", "why", "note", "wrong", "wouldHelp"] as const) {
    const field = asString(record[key]);
    if (field !== undefined) parsed[key] = field;
  }
  return parsed;
}

function readOutcomeValue(
  raw: unknown,
  recordId: string,
): RecordOutcome | undefined {
  const record = asRecordMap(raw);
  if (!record) return undefined;
  const status = asString(record.status);
  const ending = readEnding(record.ending);
  const outcome: RecordOutcome = {
    ...(ending === undefined
      ? { status: status ?? "failed" }
      : { ...(status === undefined ? {} : { status }), ending }),
    summary: asString(record.summary) ?? "Missing or invalid summary",
    concerns: readConcerns(record.concerns, recordId),
    forward: asStringArray(record.forward),
  };
  for (const [key, value] of Object.entries(record)) {
    if (key === "status" || key === "ending" || key in outcome) continue;
    outcome[key] = value;
  }
  const verdict = asString(record.verdict);
  const changeSummary = asString(record.changeSummary);
  const decision = asString(record.decision);
  if (verdict !== undefined) outcome.verdict = verdict;
  if (changeSummary !== undefined) outcome.changeSummary = changeSummary;
  if (decision !== undefined) outcome.decision = decision;
  return outcome;
}

function outcomeCandidate(
  dir: string,
  started: Record<string, unknown>,
): string | undefined {
  const declared = asString(started.outcomePath);
  if (declared !== undefined) {
    const resolved = path.resolve(dir, declared);
    const rel = path.relative(dir, resolved);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      if (fs.existsSync(resolved)) return resolved;
    }
  }
  const step = asString(started.step) ?? "";
  const current = path.join(dir, "outcome", `${step}.yaml`);
  if (fs.existsSync(current)) return current;
  const legacy = path.join(dir, "outcome.yaml");
  return fs.existsSync(legacy) ? legacy : undefined;
}

function fallbackSeq(dirName: string): number {
  const parsed = Number.parseInt(dirName.slice(0, 5), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fallbackIteration(dirName: string): number {
  const match = RECORD_ITERATION.exec(dirName);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function compactRecord(fields: Record<string, unknown>): RecordView {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) out[key] = value;
  }
  return out as unknown as RecordView;
}

interface ReadOptions {
  recordsDir: string;
  sessionsDir?: string;
}

/** Reads every record directory, sorted by seq ascending then directory name. */
export function readRecords(opts: ReadOptions): RecordView[] {
  const entries = listDir(opts.recordsDir)
    .filter((entry) => entry.isDirectory() && RECORD_DIR.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const records: RecordView[] = [];
  for (const dirName of entries) {
    const record = readRecordDirectory(
      opts.recordsDir,
      dirName,
      opts.sessionsDir,
    );
    if (record !== null) records.push(record);
  }
  return records;
}

function recordOutcome(
  dir: string,
  dirName: string,
  started: Record<string, unknown>,
  merged: Record<string, unknown>,
  errors: string[],
): RecordOutcome | undefined {
  const outcomeFile = outcomeCandidate(dir, started);
  if (outcomeFile === undefined) {
    return merged.outcome === undefined
      ? undefined
      : readOutcomeValue(merged.outcome, dirName);
  }
  const parsed = readYamlFile(outcomeFile);
  if (parsed.error !== undefined) {
    errors.push(`outcome: ${parsed.error}`);
    return undefined;
  }
  return readOutcomeValue(parsed.value, dirName);
}

function readRecordDirectory(
  recordsDir: string,
  dirName: string,
  sessionsDir: string | undefined,
): RecordView | null {
  const dir = path.join(recordsDir, dirName);
  const startedFile = readYamlFile(path.join(dir, "started.yaml"));
  if (startedFile.missing) return null;
  const startedRecord = asRecordMap(startedFile.value);
  if (startedFile.error !== undefined || startedRecord === undefined) {
    return {
      id: dirName,
      path: `records/${dirName}`,
      seq: fallbackSeq(dirName),
      iteration: fallbackIteration(dirName),
      step: "unknown",
      round: 0,
      actor: "unknown",
      live: true,
      error: `started.yaml: ${startedFile.error ?? "not a mapping"}`,
    };
  }
  const endFile = readYamlFile(path.join(dir, "end.yaml"));
  const endRecord = endFile.missing ? undefined : asRecordMap(endFile.value);
  const merged: Record<string, unknown> = {
    ...startedRecord,
    ...(endRecord ?? {}),
  };
  const errors: string[] = [];
  if (endFile.error !== undefined) errors.push(`end.yaml: ${endFile.error}`);
  const outcome = recordOutcome(dir, dirName, startedRecord, merged, errors);
  const transcriptPath = asString(merged.transcript);
  const endedAt = asString(merged.endedAt);
  return compactRecord({
    id: dirName,
    path: `records/${dirName}`,
    seq: asNumber(merged.seq) ?? fallbackSeq(dirName),
    iteration: asNumber(merged.iteration) ?? fallbackIteration(dirName),
    slug: asString(merged.slug),
    step: asString(merged.step) ?? "unknown",
    prompt: asString(merged.prompt),
    round: asNumber(merged.round) ?? 0,
    actor: asString(merged.actor) ?? "unknown",
    alias: asString(merged.alias),
    architect: asString(merged.architect),
    model: readModel(merged.model),
    launchReason: asString(merged.launchReason),
    launchKind: asString(merged.launchKind),
    revision: asNumber(merged.revision),
    base: asString(merged.base),
    taskHash: asString(merged.taskHash),
    startedAt: asString(merged.startedAt),
    endedAt,
    live: endedAt === undefined,
    ok: asBoolean(merged.ok),
    stop: merged.stop,
    usage: readUsage(merged.usage),
    transcriptId:
      transcriptPath === undefined
        ? undefined
        : transcriptIdForPath(transcriptPath, sessionsDir, dirName),
    transcriptAvailable:
      transcriptPath === undefined ? undefined : fs.existsSync(transcriptPath),
    transcriptPath,
    session: readRecordSession(merged.session),
    outcome,
    commit: asString(merged.commit),
    edits: readEdits(merged.edits),
    testRuns: asNumber(merged.testRuns),
    wallMs: asNumber(merged.wallMs),
    error: errors.length > 0 ? errors.join("; ") : undefined,
  });
}

/** Summary row for task details; keeps target lists small. */
export function taskRecordSummary(record: RecordView): TaskRecordSummary {
  return compactRecord({
    id: record.id,
    path: record.path,
    seq: record.seq,
    iteration: record.iteration,
    step: record.step,
    round: record.round,
    actor: record.actor,
    alias: record.alias,
    model: record.model,
    live: record.live,
    outcomeStatus: record.outcome?.status,
    outcomeSummary: record.outcome?.summary,
    outcomeEnding: record.outcome?.ending,
    verdict: record.outcome?.verdict,
    commit: record.commit,
    transcriptId: record.transcriptId,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
  }) as unknown as TaskRecordSummary;
}
