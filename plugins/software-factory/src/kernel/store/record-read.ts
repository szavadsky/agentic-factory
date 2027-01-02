/** One record directory's parse from its YAML files, shared by the async and sync walks. */

import fs from "node:fs";
import path from "node:path";
import { isJsonObject } from "../../core/json.js";
import { readCause } from "../cause.js";
import type { RecordEnd, RecordStart, StepRecord } from "../types.js";
import { normalizeOutcome } from "./outcome-normalize.js";
import {
  LEGACY_OUTCOME,
  readOptionalYaml,
  readOptionalYamlSync,
} from "./record-commit.js";
import { readRecordEnd } from "./record-identity.js";
import { currentStep } from "../steps.js";

/** Where a record's new outcome is written: the declared path, else `outcome/<step>.yaml`. */
export function outcomeRelPath(
  meta: Pick<RecordStart, "step" | "outcomePath">,
): string {
  return meta.outcomePath ?? path.join("outcome", `${meta.step}.yaml`);
}

/**
 * The outcome file a record directory holds: the new path when it exists,
 * else the legacy `outcome.yaml`; the new path when neither does.
 */
export function outcomeFileIn(
  dir: string,
  meta: Pick<RecordStart, "step" | "outcomePath">,
): string {
  const current = path.join(dir, outcomeRelPath(meta));
  if (fs.existsSync(current)) return current;
  const legacy = path.join(dir, LEGACY_OUTCOME);
  return fs.existsSync(legacy) ? legacy : current;
}

/** Merges a record's halves under its current step name; a dropped session is deleted outright. */
export function mergeRecord(
  started: StepRecord,
  ended: RecordEnd & { endedAt?: string },
): StepRecord {
  const record: StepRecord = { ...started, ...ended };
  const step = currentStep(record.step);
  if (step !== record.step)
    Object.assign(record, { step, folderStep: record.step });
  if (ended.sessionDropped === true) delete record.session;
  return record;
}

function recordFromParts(
  dir: string,
  name: string,
  started: Record<string, unknown>,
  end: unknown,
  delivered: unknown,
): { record: StepRecord; sealed: boolean } {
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

/**
 * One record directory's record; null when the directory is not a record.
 * `sealed` means `end.yaml` committed: the parse is safe to keep.
 */
export async function readRecordDir(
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
  return recordFromParts(dir, name, started, end, delivered);
}

/** Synchronous `readRecordDir` for callers that cannot await, such as target resolution. */
export function readRecordDirSync(
  dir: string,
  name: string,
): { record: StepRecord; sealed: boolean } | null {
  const started = readOptionalYamlSync(path.join(dir, "started.yaml"));
  if (!isJsonObject(started) || typeof started.seq !== "number") return null;
  const end = readOptionalYamlSync(path.join(dir, "end.yaml"));
  const delivered = readOptionalYamlSync(
    outcomeFileIn(dir, started as unknown as StepRecord),
  );
  return recordFromParts(dir, name, started, end, delivered);
}
