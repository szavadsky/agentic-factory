import { logger } from "../../core/logger.js";
import type { RecordEnd, RecordStart } from "../types/records.js";

type RecordIdentityKey = Exclude<keyof RecordStart, keyof RecordEnd> | "seq";

/**
 * Keys owned by `started.yaml` (`RecordStart` minus `RecordEnd`, plus the
 * store-stamped `seq`). Shared end-settled fields (`model`, `session`,
 * `commit`, `refMoves`) stay out so `end.yaml` continues to settle them.
 */
export const RECORD_IDENTITY_KEYS = [
  "seq",
  "iteration",
  "slug",
  "step",
  "round",
  "actor",
  "startedAt",
  "architect",
  "launchReason",
  "alias",
  "taskHash",
  "revision",
  "base",
  "repo",
  "checkoutWrites",
  "outcomePath",
] as const satisfies readonly RecordIdentityKey[];

const IDENTITY_KEY_SET: ReadonlySet<string> = new Set(RECORD_IDENTITY_KEYS);

type AssertNever<T extends never> = T;
type _AssertAllIdentityKeys = AssertNever<
  Exclude<RecordIdentityKey, (typeof RECORD_IDENTITY_KEYS)[number]>
>;

/** Drops every `started.yaml`-owned identity key from an end payload. */
export function stripRecordIdentity<T extends object>(
  end: T,
): { cleaned: T; stripped: string[] } {
  const cleaned: Record<string, unknown> = {};
  const stripped: string[] = [];
  for (const [key, value] of Object.entries(end)) {
    if (IDENTITY_KEY_SET.has(key)) {
      if (value !== undefined) stripped.push(key);
      continue;
    }
    cleaned[key] = value;
  }
  return { cleaned: cleaned as T, stripped };
}

/**
 * Strips `started.yaml`-owned identity keys from a parsed `end.yaml` object,
 * emitting one warning naming the record dir when any identity key was present.
 */
export function readRecordEnd(
  dir: string,
  end: unknown,
): RecordEnd & { endedAt?: string } {
  if (typeof end !== "object" || end === null || Array.isArray(end)) {
    return {};
  }
  const { cleaned, stripped } = stripRecordIdentity(
    end as RecordEnd & { endedAt?: string },
  );
  if (stripped.length > 0) {
    logger.warn(
      `[factory] record ${dir}: end.yaml carries identity key(s) (${stripped.join(", ")}); using started.yaml`,
    );
  }
  return cleaned;
}
