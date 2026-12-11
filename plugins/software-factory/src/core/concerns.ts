import { createHash } from "node:crypto";
import type {
  Concern,
  ConcernInput,
  RecordedConcern,
} from "./concern-types.js";

export type { ConcernInput, RecordedConcern } from "./concern-types.js";

/** Normalized concern text: trimmed, whitespace collapsed, lowercased. */
export function normalizeConcernText(s: string): string {
  return s.trim().replace(/\s+/g, " ").toLowerCase();
}

const locationOf = (l?: { file?: string; line?: number }) =>
  [l?.file?.trim() ?? null, l?.line ?? null] as const;
const hash = (prefix: string, parts: unknown[]) =>
  `${prefix}-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 10)}`;

/** Stable concern identity: kind, normalized summary, location. */
export function concernFingerprint(c: ConcernInput): string {
  return hash("c", [
    c.kind,
    normalizeConcernText(c.summary),
    ...locationOf(c.location),
  ]);
}

/**
 * A recorded concern's id: kind and normalized text only. Evidence and the
 * task that raised it never form identity, so the same concern maps to one
 * hold file and pack line wherever and by whomever it is raised.
 */
export function recordedConcernId(c: RecordedConcern): string {
  return concernFingerprint({
    kind: c.kind as Concern["kind"],
    summary: c.text,
  });
}

/**
 * Pre-change recorded concern id, kept only to read stores written by older
 * versions: kind, normalized text and evidence. Evidence never forms the
 * identity of a newly recorded concern; use recordedConcernId for those.
 */
export function legacyRecordedConcernId(c: RecordedConcern): string {
  return concernFingerprint({
    kind: c.kind as Concern["kind"],
    summary: c.text,
    ...(c.evidence ? { location: { file: c.evidence } } : {}),
  });
}

/**
 * Identity of a failing check: its gate and test identity, normalized.
 * Evidence and the task that raised it never form identity.
 */
export function failingCheckConcernId(
  gate: string,
  testIdentity: string,
): string {
  return hash("fc", [
    normalizeConcernText(gate),
    normalizeConcernText(testIdentity),
  ]);
}
