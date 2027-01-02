/** One stored outcome normalized for the kernel, shared by record and dashboard readers. */

import { isJsonObject } from "../../core/json.js";
import { legacyFyiConcernIndexes } from "../legacy-outcome.js";
import type { RecordedOutcome } from "../types.js";
import { migrateStallRoutes } from "../types/outcome.js";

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
 * Exported for dashboard readers.
 */
export function normalizeOutcome(
  raw: unknown,
  recordId: string,
): RecordedOutcome {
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
