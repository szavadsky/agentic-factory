/** Dashboard reports view: both report series read from the goal's reports folder. */

import fs from "node:fs";
import path from "node:path";
import { parseReportFile } from "../kernel/reports/files.js";
import { REPORTS_DIR } from "../kernel/reports/types.js";
import type { StatusDocument } from "../kernel/status-types.js";
import { listDir } from "./read.js";
import { filterItems } from "./search.js";
import type { RecordView, ReportsView, ReportView } from "./view-types.js";

const TRIGGER_LINE = /^- trigger: (.+)$/m;
const TOKEN_CHAR = /[A-Za-z0-9_#-]/;

/** First standalone occurrence of `token` in `text`, or -1. */
function mentionIndex(text: string, token: string): number {
  if (token === "") return -1;
  let from = 0;
  for (;;) {
    const index = text.indexOf(token, from);
    if (index === -1) return -1;
    const before = index === 0 ? "" : text[index - 1]!;
    const after =
      index + token.length >= text.length ? "" : text[index + token.length]!;
    if (!TOKEN_CHAR.test(before) && !TOKEN_CHAR.test(after)) return index;
    from = index + 1;
  }
}

/** Known tokens mentioned in the report, in order of their first mention. */
function referenced(body: string, tokens: Iterable<string>): string[] {
  const found: Array<{ token: string; index: number }> = [];
  for (const token of new Set(tokens)) {
    const index = mentionIndex(body, token);
    if (index !== -1) found.push({ token, index });
  }
  return found
    .sort((a, b) => a.index - b.index || a.token.localeCompare(b.token))
    .map((entry) => entry.token);
}

function knownTasks(
  status: StatusDocument | null,
  records: readonly RecordView[],
): string[] {
  const slugs = new Set<string>();
  for (const group of Object.values(status?.tasks ?? {})) {
    for (const task of group) slugs.add(task.slug);
  }
  for (const record of records) {
    if (record.slug !== undefined) slugs.add(record.slug);
  }
  return [...slugs];
}

function knownConcerns(
  status: StatusDocument | null,
  records: readonly RecordView[],
): string[] {
  const ids = new Set<string>();
  for (const concern of status?.openConcerns ?? []) {
    if (concern.id !== undefined) ids.add(concern.id);
  }
  for (const record of records) {
    for (const concern of record.outcome?.concerns ?? []) {
      ids.add(concern.id);
    }
  }
  return [...ids];
}

function readReportDir(dir: string): fs.Dirent[] {
  try {
    return listDir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return [];
    }
    throw err;
  }
}

function readBody(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === "ENOENT" ||
      code === "EISDIR" ||
      code === "EACCES" ||
      code === "EPERM"
    ) {
      return undefined;
    }
    throw err;
  }
}

/** Reads and sorts both report series newest first; unreadable files are skipped. */
export function readReportViews(
  goalDir: string,
  status: StatusDocument | null,
  records: readonly RecordView[],
): ReportView[] {
  const dir = path.join(goalDir, REPORTS_DIR);
  const entries = readReportDir(dir)
    .filter((entry) => entry.isFile())
    .flatMap((entry) => {
      const report = parseReportFile(entry.name);
      return report === undefined ? [] : [report];
    });
  const tasks = knownTasks(status, records);
  const concerns = knownConcerns(status, records);
  const recordIds = records.map((record) => record.id);
  const views: ReportView[] = [];
  for (const entry of entries) {
    const body = readBody(path.join(dir, entry.name));
    if (body === undefined) continue;
    const trigger = TRIGGER_LINE.exec(body)?.[1]?.trim();
    views.push({
      name: entry.name,
      kind: entry.kind,
      at: new Date(entry.at).toISOString(),
      path: entry.rel,
      ...(trigger === undefined || trigger === "" ? {} : { trigger }),
      body,
      tasks: referenced(body, tasks),
      concerns: referenced(body, concerns),
      records: referenced(body, recordIds),
    });
  }
  return views.sort(
    (a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name),
  );
}

interface ReportsViewInput {
  goalDir: string;
  status: StatusDocument | null;
  records: readonly RecordView[];
  query?: string;
}

/** Builds the report history view, applying the dashboard search language. */
export function buildReportsView(input: ReportsViewInput): ReportsView {
  const queryText = input.query?.trim() ?? "";
  const reports = filterItems(
    readReportViews(input.goalDir, input.status, input.records),
    queryText,
  );
  return {
    reports,
    ...(queryText === "" ? {} : { query: queryText }),
  };
}
