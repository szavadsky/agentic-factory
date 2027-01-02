import { isJsonObject } from "../../core/json.js";
import { logger } from "../../core/logger.js";
import type { RecordEnd, RecordStart, StepRecord } from "../types/records.js";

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
  "prompt",
  "outputKind",
  "flowRevision",
  "round",
  "actor",
  "owner",
  "startedAt",
  "architect",
  "launchReason",
  "planCheckOrigin",
  "followUpReviewSlugs",
  "alias",
  "taskHash",
  "signalKind",
  "standaloneUpscope",
  "revision",
  "base",
  "startCommit",
  "startTree",
  "startCommits",
  "repo",
  "platform",
  "checkoutWrites",
  "undescribedFields",
  "shownConcerns",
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
  if (!isJsonObject(end)) {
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

/**
 * Every seq several records carry, first-seen order: a legacy graft survivor
 * or a planted twin. Each entry names the seq and the records carrying it, in
 * read order. Readers fold the first and report the rest, never cross-pair.
 */
export function duplicateSeqs(
  records: readonly StepRecord[],
): { seq: number; records: StepRecord[] }[] {
  const bySeq = new Map<number, StepRecord[]>();
  for (const record of records) {
    const group = bySeq.get(record.seq);
    if (group) group.push(record);
    else bySeq.set(record.seq, [record]);
  }
  const duplicates: { seq: number; records: StepRecord[] }[] = [];
  for (const [seq, group] of bySeq) {
    if (group.length > 1) duplicates.push({ seq, records: group });
  }
  return duplicates;
}

/**
 * The one fold-first-per-seq rule every seq-keyed reader shares: the first
 * record per seq in first-seen order. An unsealed first-seen upgrades to its
 * sealed twin so the end counts; the duplicate itself is reported through
 * `duplicateSeqs`, never cross-paired.
 */
export function foldFirstBySeq(records: readonly StepRecord[]): StepRecord[] {
  const picked = new Map<number, StepRecord>();
  const sealed = new Set<number>();
  for (const record of records) {
    if (!picked.has(record.seq)) {
      picked.set(record.seq, record);
      if (record.endedAt !== undefined) sealed.add(record.seq);
    } else if (!sealed.has(record.seq) && record.endedAt !== undefined) {
      picked.set(record.seq, record);
      sealed.add(record.seq);
    }
  }
  return [...picked.values()];
}

/**
 * Warns once per seq several records carry, naming the record dirs in sorted
 * order so the line is stable whatever order the directory read returned.
 */
export function reportDuplicateSeqs(
  records: readonly StepRecord[],
  dirOf: (record: StepRecord) => string,
): void {
  for (const dup of duplicateSeqs(records)) {
    const names = dup.records.map(dirOf).sort();
    logger.warn(
      `[factory] records: duplicate seq ${dup.seq} shared by ${names.join(", ")}; folding the first only`,
    );
  }
}

/** One record directory's name: `NNNNN-i<iteration>[-<slug>]-<step>-r<round>`. */
export function recordDirName(
  seq: number,
  meta: RecordStart & Pick<StepRecord, "folderStep">,
): string {
  const slug = meta.slug ? `-${meta.slug}` : "";
  return `${String(seq).padStart(5, "0")}-i${meta.iteration}${slug}-${meta.folderStep ?? meta.step}-r${meta.round}`;
}
