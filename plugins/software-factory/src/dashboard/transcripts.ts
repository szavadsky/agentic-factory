/** Transcript catalog over the session store and record references, plus tail views. */

import fs from "node:fs";
import path from "node:path";
import { asRecordMap, asString, listDir } from "./read.js";
import type { RecordView } from "./view-types.js";
import type {
  TranscriptDetail,
  TranscriptLine,
  TranscriptRecordRef,
  TranscriptSummary,
} from "./view-types.js";
import { matchesQuery, parseQuery } from "./search.js";
import type { ParsedQuery } from "./search-types.js";
import { tailLines } from "./tail.js";
import { transcriptIdForPath } from "./transcript-paths.js";

/** A transcript modified this recently without a live record still reads as live. */
const LIVE_MTIME_MS = 60_000;
const RAW_PREVIEW_CHARS = 4_000;
const TEXT_PREVIEW_CHARS = 8_000;

interface ListOptions {
  sessionsDir?: string;
  records: readonly RecordView[];
  now?: number;
}

function transcriptSummaryFromFile(
  file: string,
  id: string,
  now: number,
): TranscriptSummary | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  if (!stat.isFile()) return undefined;
  const launchId = id.includes("/") ? id.split("/")[0] : undefined;
  const harness = id.includes("/")
    ? (id.split("/")[1] ?? "unknown")
    : "unknown";
  const sessionId = path.basename(file, ".ndjson");
  return {
    id,
    sessionId,
    harness,
    ...(launchId === undefined ? {} : { launchId }),
    path: file,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    live: now - stat.mtimeMs <= LIVE_MTIME_MS,
    retained: true,
    records: [],
  };
}

function scanSessionStore(
  sessionsDir: string,
  now: number,
): Map<string, TranscriptSummary> {
  const found = new Map<string, TranscriptSummary>();
  for (const launch of listDir(sessionsDir)) {
    if (!launch.isDirectory()) continue;
    const acpxDir = path.join(sessionsDir, launch.name, "acpx");
    for (const harness of listDir(acpxDir)) {
      if (!harness.isDirectory()) continue;
      const transcriptsDir = path.join(acpxDir, harness.name, "transcripts");
      for (const file of listDir(transcriptsDir)) {
        if (!file.isFile() || !file.name.endsWith(".ndjson")) continue;
        const full = path.join(transcriptsDir, file.name);
        const id = transcriptIdForPath(full, sessionsDir);
        const summary = transcriptSummaryFromFile(full, id, now);
        if (summary) found.set(id, summary);
      }
    }
  }
  return found;
}

function recordRef(record: RecordView): TranscriptRecordRef {
  return {
    id: record.id,
    path: record.path,
    ...(record.slug === undefined ? {} : { slug: record.slug }),
    step: record.step,
    ...(record.alias === undefined ? {} : { alias: record.alias }),
    iteration: record.iteration,
    round: record.round,
    live: record.live,
  };
}

function applyPrimaryRecord(
  summary: TranscriptSummary,
  record: RecordView,
): void {
  summary.slug = record.slug;
  summary.step = record.step;
  summary.alias = record.alias;
  summary.iteration = record.iteration;
  summary.round = record.round;
  summary.recordPath = record.path;
  summary.taskSlug = record.slug;
  if (record.live) summary.live = true;
}

function attachRecord(
  summaries: Map<string, TranscriptSummary>,
  record: RecordView,
  now: number,
): void {
  if (record.transcriptId === undefined) return;
  let summary = summaries.get(record.transcriptId);
  if (
    summary === undefined &&
    record.transcriptPath !== undefined &&
    fs.existsSync(record.transcriptPath)
  ) {
    summary = transcriptSummaryFromFile(
      record.transcriptPath,
      record.transcriptId,
      now,
    );
    if (summary) summaries.set(summary.id, summary);
  }
  if (summary === undefined) return;
  summary.records.push(recordRef(record));
  applyPrimaryRecord(summary, record);
}

/** Lists every kept transcript on disk, linking record turns and live state. */
export function listTranscripts(opts: ListOptions): TranscriptSummary[] {
  const now = opts.now ?? Date.now();
  const summaries =
    opts.sessionsDir === undefined
      ? new Map<string, TranscriptSummary>()
      : scanSessionStore(opts.sessionsDir, now);
  for (const record of opts.records) {
    attachRecord(summaries, record, now);
  }
  return [...summaries.values()].sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id),
  );
}

function textParts(value: unknown): string {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = asRecordMap(value);
    const text = asString(record?.text);
    if (text !== undefined) return text;
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        const record = asRecordMap(entry);
        const text = asString(record?.text);
        return text ?? "";
      })
      .filter((entry) => entry !== "")
      .join("\n");
  }
  return "";
}

function extractText(
  update: Record<string, unknown> | undefined,
  sessionUpdate: string | undefined,
): string | undefined {
  if (!update) return undefined;
  const content = textParts(update.content);
  if (content !== "") return content;
  const delta = asString(update.delta);
  if (delta !== undefined) return delta;
  if (sessionUpdate === "tool_call") {
    const name = asString(update.name);
    const title = asString(update.title);
    return [name, title].filter((part) => part !== undefined).join(": ");
  }
  if (sessionUpdate === "tool_call_update") {
    const output = textParts(
      asRecordMap(update.rawOutput)?.content ?? update.rawOutput,
    );
    if (output !== "") return output;
    return asString(update.status);
  }
  if (sessionUpdate === "plan" && Array.isArray(update.entries)) {
    return update.entries
      .map((entry) => {
        const record = asRecordMap(entry);
        return `${asString(record?.status) ?? "?"}: ${asString(record?.content) ?? ""}`;
      })
      .join("\n");
  }
  return undefined;
}

function lineKindAndFields(record: Record<string, unknown>): {
  kind: string;
  method?: string;
  role?: string;
  text?: string;
  timestamp?: string;
  summary: string;
} {
  const method = asString(record.method);
  const error = asRecordMap(record.error);
  const result = asRecordMap(record.result);
  const params = asRecordMap(record.params);
  const update = asRecordMap(params?.update) ?? params;
  const sessionUpdate = asString(update?.sessionUpdate);
  const kind =
    sessionUpdate ??
    method ??
    (error ? "error" : result ? "result" : "message");
  const text = extractText(update, sessionUpdate);
  const errorMessage = asString(error?.message);
  const timestamp =
    asString(record.timestamp) ??
    asString(record.time) ??
    asString(update?.timestamp);
  let role: string | undefined;
  if (
    sessionUpdate === "agent_message_chunk" ||
    sessionUpdate === "agent_thought_chunk"
  ) {
    role = "assistant";
  } else if (sessionUpdate?.startsWith("tool_")) {
    role = "tool";
  }
  const summarySource =
    text ??
    errorMessage ??
    asString(update?.title) ??
    asString(update?.status) ??
    kind;
  const summary = summarySource.replace(/\s+/g, " ").trim().slice(0, 160);
  return {
    kind,
    ...(method === undefined ? {} : { method }),
    ...(role === undefined ? {} : { role }),
    ...(text === undefined ? {} : { text }),
    ...(timestamp === undefined ? {} : { timestamp }),
    summary,
  };
}

interface NormalizedLine {
  display: TranscriptLine;
  search: Record<string, unknown>;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Normalizes one ndjson frame into display fields and searchable values. */
export function normalizeTranscriptLine(
  rawLine: string,
  index: number,
): NormalizedLine {
  const rawBytes = Buffer.byteLength(rawLine, "utf8");
  let parsed: unknown;
  let validJson = true;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    validJson = false;
  }
  const record = validJson ? asRecordMap(parsed) : undefined;
  const base = record
    ? lineKindAndFields(record)
    : {
        kind: "raw",
        text: rawLine,
        summary: rawLine.replace(/\s+/g, " ").trim().slice(0, 160),
      };
  const fullText = base.text;
  const rawPreview = truncate(rawLine, RAW_PREVIEW_CHARS);
  const textPreview =
    fullText === undefined ? undefined : truncate(fullText, TEXT_PREVIEW_CHARS);
  const display: TranscriptLine = {
    index,
    kind: base.kind,
    ...(base.method === undefined ? {} : { method: base.method }),
    ...(base.role === undefined ? {} : { role: base.role }),
    ...(textPreview === undefined ? {} : { text: textPreview }),
    ...(base.timestamp === undefined ? {} : { timestamp: base.timestamp }),
    summary: base.summary,
    raw: rawPreview,
    rawBytes,
    truncated:
      rawPreview.length < rawLine.length ||
      (fullText !== undefined && textPreview !== fullText),
  };
  const search: Record<string, unknown> = {
    kind: base.kind,
    ...(base.method === undefined ? {} : { method: base.method }),
    ...(base.role === undefined ? {} : { role: base.role }),
    ...(fullText === undefined ? {} : { text: fullText }),
    ...(base.timestamp === undefined ? {} : { timestamp: base.timestamp }),
    summary: base.summary,
    raw: rawLine,
  };
  return { display, search };
}

function matchingLines(
  rawLines: readonly string[],
  query: ParsedQuery,
): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  for (const [index, rawLine] of rawLines.entries()) {
    const normalized = normalizeTranscriptLine(rawLine, index);
    if (matchesQuery(normalized.search, query)) {
      lines.push(normalized.display);
    }
  }
  return lines;
}

interface DetailOptions {
  lines: number;
  query?: string;
  initialChunkBytes?: number;
  now?: number;
}

/**
 * Reads the last `lines` complete frames of a transcript and filters them
 * with the shared query language. Returns null when the file vanished.
 */
export function readTranscriptDetail(
  transcript: TranscriptSummary,
  opts: DetailOptions,
): TranscriptDetail | null {
  const queryText = opts.query?.trim() ?? "";
  const query = parseQuery(queryText);
  let tail: ReturnType<typeof tailLines>;
  try {
    tail = tailLines(transcript.path, {
      lines: opts.lines,
      ...(opts.initialChunkBytes === undefined
        ? {}
        : { initialChunkBytes: opts.initialChunkBytes }),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const now = opts.now ?? Date.now();
  const stat = fs.statSync(transcript.path);
  const fresh: TranscriptSummary = {
    ...transcript,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    live:
      transcript.records.some((entry) => entry.live) ||
      now - stat.mtimeMs <= LIVE_MTIME_MS,
  };
  const lines = matchingLines(tail.lines, query);
  return {
    transcript: fresh,
    lines,
    requestedLines: opts.lines,
    startOffset: tail.startOffset,
    bytesRead: tail.bytesRead,
    fileBytes: tail.fileBytes,
    hasMoreBefore: tail.hasMoreBefore,
    matched: lines.length,
    ...(queryText === "" ? {} : { query: queryText }),
  };
}

/** Looks up one listed transcript by id. */
export function findTranscript(
  transcripts: readonly TranscriptSummary[],
  id: string,
): TranscriptSummary | undefined {
  return transcripts.find((entry) => entry.id === id);
}
