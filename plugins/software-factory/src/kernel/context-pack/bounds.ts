/** UTF-8 byte budgets, compact forwarded previews and section selection. */

import type {
  ForwardedConcern,
  PackSection,
  PackSectionBlock,
} from "./types.js";

/** Preview ceiling; a bounded forwarded preview stays under this byte budget. */
export const PACK_SECTION_MAX_BYTES = 6 * 1024;

/** Character cap for a collapsed one-line section summary. */
export const PACK_SECTION_SUMMARY_MAX = 280;

/**
 * Collapses whitespace to single spaces and caps the result at
 * PACK_SECTION_SUMMARY_MAX characters, ending with an ellipsis when shortened.
 */
export function cappedSummary(summary: string): string {
  const text = summary.trim().replace(/\s+/g, " ");
  if (text.length <= PACK_SECTION_SUMMARY_MAX) return text;
  return `${text.slice(0, PACK_SECTION_SUMMARY_MAX - 1)}…`;
}

/** Whole-render ceiling; optional sections drop before required cues. */
export const PACK_TOTAL_MAX_BYTES = 32 * 1024;

/** UTF-8 caps for one compact forwarded preview line. */
export const PACK_FORWARDED_EXCERPT_BYTES = 160;
export const PACK_FORWARDED_EVIDENCE_BYTES = 120;
export const PACK_FORWARDED_SOURCE_BYTES = 120;
export const PACK_FORWARDED_REASON_BYTES = 160;

/** Bytes of serialized lines, exactly as `lines.join("\n") + "\n"` encodes them. */
export function serializedBytes(lines: readonly string[]): number {
  let bytes = 0;
  for (const line of lines) bytes += Buffer.byteLength(line, "utf8") + 1;
  return bytes;
}

/** One serialized line including its newline. */
export function lineBytes(line: string): number {
  return Buffer.byteLength(line, "utf8") + 1;
}

interface TruncatedUtf8 {
  text: string;
  truncated: boolean;
}

/**
 * Truncates to at most maxBytes UTF-8 bytes without splitting a code point,
 * appending an ellipsis when the text is shortened.
 */
export function truncateUtf8(text: string, maxBytes: number): TruncatedUtf8 {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const ellipsis = "…";
  const budget = maxBytes - Buffer.byteLength(ellipsis, "utf8");
  if (budget <= 0) return { text: "", truncated: true };
  let used = 0;
  let out = "";
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
  }
  return { text: `${out}${ellipsis}`, truncated: true };
}

/** Actionable cue for a forwarded preview that omitted entries; exact count. */
export function forwardedOmittedCue(omitted: number, total: number): string {
  return `- omitted ${omitted} of ${total} forwarded ${total === 1 ? "concern" : "concerns"} from this preview`;
}

/** Targeted pointer for one oversized forwarded entry's exact data entry. */
export function forwardedExactEntryPointer(
  id: string,
  dataPath: string,
): string {
  return `exact entry: ${dataPath} (#forwarded id \`${id}\`)`;
}

/** One compact preview line: stable id, UTF-8-safe excerpt and exact-entry pointer when truncated. */
export function forwardedPreviewLine(
  concern: ForwardedConcern,
  held: readonly string[],
  dataPath: string,
): string {
  const repeats =
    concern.occurrences && concern.occurrences > 1
      ? ` x${concern.occurrences}`
      : "";
  const holds =
    held.length > 0 ? ` · holds ${[...held].sort().join(", ")}` : "";
  const text = truncateUtf8(concern.text, PACK_FORWARDED_EXCERPT_BYTES);
  const evidence = concern.evidence
    ? truncateUtf8(concern.evidence, PACK_FORWARDED_EVIDENCE_BYTES)
    : undefined;
  const source = truncateUtf8(concern.source, PACK_FORWARDED_SOURCE_BYTES);
  const reason = concern.reason
    ? truncateUtf8(concern.reason, PACK_FORWARDED_REASON_BYTES)
    : undefined;
  const earlier = concern.earlier
    ? truncateUtf8(concern.earlier, PACK_FORWARDED_REASON_BYTES)
    : undefined;
  const truncated =
    text.truncated ||
    (evidence?.truncated ?? false) ||
    (reason?.truncated ?? false) ||
    (earlier?.truncated ?? false) ||
    source.truncated;
  const evidencePart = evidence ? ` (${evidence.text})` : "";
  const decisionPart = reason ? ` · decision: ${reason.text}` : "";
  const earlierPart = earlier ? ` · reopened after ${earlier.text}` : "";
  const pointer = truncated
    ? ` — ${forwardedExactEntryPointer(concern.id, dataPath)}`
    : "";
  return `- [${concern.kind}]${repeats} \`${concern.id}\` ${text.text}${evidencePart}${holds}${decisionPart}${earlierPart} — ${source.text}${pointer}`;
}

interface ForwardedBoundsOptions {
  heading: string;
  summary: string;
  dataPath?: string;
}

interface ForwardedBounds {
  preview: readonly string[];
  previewIds: string[];
  allIds: string[];
}

function pickForwardedPreview(
  concerns: readonly ForwardedConcern[],
  heldBy: ReadonlyMap<string, readonly string[]>,
  dataPath: string,
  baseUsed: number,
): { lines: string[]; used: number } {
  let used = baseUsed;
  const lines: string[] = [];
  for (const concern of concerns) {
    const line = forwardedPreviewLine(
      concern,
      heldBy.get(concern.id) ?? [],
      dataPath,
    );
    const added = lineBytes(line);
    if (used + added >= PACK_SECTION_MAX_BYTES) break;
    lines.push(line);
    used += added;
  }
  return { lines, used };
}

function trimPreviewForCue(
  lines: string[],
  baseUsed: number,
  total: number,
): { lines: string[]; shown: number; cue: string | undefined } {
  if (lines.length === total) {
    return { lines, shown: lines.length, cue: undefined };
  }
  let used = baseUsed;
  let shown = lines.length;
  let cue = forwardedOmittedCue(total - shown, total);
  while (lines.length > 0 && used + lineBytes(cue) >= PACK_SECTION_MAX_BYTES) {
    shown -= 1;
    used -= lineBytes(lines.pop()!);
    cue = forwardedOmittedCue(total - shown, total);
  }
  return { lines, shown, cue };
}

function buildForwardedPreview(
  concerns: readonly ForwardedConcern[],
  heldBy: ReadonlyMap<string, readonly string[]>,
  heading: string,
  summary: string,
  dataPath: string,
  allIds: string[],
): { preview: string[]; previewIds: string[] } {
  const prefix = ["", heading, `- ${summary}`];
  const pointerLine = `- full: ${dataPath} (#forwarded)`;
  const baseUsed = serializedBytes(prefix) + lineBytes(pointerLine);
  const picked = pickForwardedPreview(concerns, heldBy, dataPath, baseUsed);
  const trimmed = trimPreviewForCue(picked.lines, picked.used, concerns.length);
  const preview = [...prefix, pointerLine, ...trimmed.lines];
  if (trimmed.cue) preview.push(trimmed.cue);
  return { preview, previewIds: allIds.slice(0, trimmed.shown) };
}

/**
 * Builds the bounded forwarded inventory: a stable-order preview carrying
 * concrete ids and exact pointers, never pasted bodies.
 */
export function boundForwarded(
  concerns: readonly ForwardedConcern[],
  heldBy: ReadonlyMap<string, readonly string[]>,
  opts: ForwardedBoundsOptions,
): ForwardedBounds {
  const allIds = concerns.map((concern) => concern.id);
  if (concerns.length === 0 || !opts.dataPath) {
    return { preview: [], previewIds: [], allIds };
  }
  const { preview, previewIds } = buildForwardedPreview(
    concerns,
    heldBy,
    opts.heading,
    opts.summary,
    opts.dataPath,
    allIds,
  );
  return { preview, previewIds, allIds };
}

/**
 * Builds the forwarded section block: undefined when there are no forwarded
 * concerns, otherwise the preview as the required compact block.
 */
export function forwardedBlock(
  count: number,
  forwarded: ForwardedBounds,
): PackSectionBlock | undefined {
  if (count === 0) return undefined;
  if (forwarded.preview.length === 0) {
    throw new Error(
      "collapsed pack section `forwarded` needs the status data path",
    );
  }
  return {
    key: "forwarded",
    compact: forwarded.preview,
    required: true,
  };
}

interface CompactSectionsOptions {
  sections: readonly PackSection[];
  /** Chosen sections; absent includes every section that has content. */
  selected?: ReadonlySet<PackSection>;
  present: (section: PackSection) => boolean;
  dataPath?: string;
  prebuilt?: ReadonlyMap<string, PackSectionBlock>;
  requiredKeys: readonly string[];
  compact: (section: PackSection, dataPath: string) => readonly string[];
}

/** Builds one compact block per carried section, in render order. */
export function compactSections(
  opts: CompactSectionsOptions,
): PackSectionBlock[] {
  const blocks: PackSectionBlock[] = [];
  for (const section of opts.sections) {
    if (opts.selected !== undefined && !opts.selected.has(section)) continue;
    if (!opts.present(section)) continue;
    const ready = opts.prebuilt?.get(section);
    if (ready) {
      blocks.push(ready);
      continue;
    }
    if (!opts.dataPath) {
      throw new Error(
        `collapsed pack section \`${section}\` needs the status data path`,
      );
    }
    blocks.push({
      key: section,
      compact: opts.compact(section, opts.dataPath),
      required: opts.requiredKeys.includes(section),
    });
  }
  return blocks;
}

/**
 * Assembles compact blocks under the whole-render byte cap: required blocks
 * stay, optional blocks drop from the end when the floor exceeds the cap.
 */
export function assembleBoundedPack(
  header: string,
  sections: readonly PackSectionBlock[],
): { text: string } {
  const active = sections.map((section) => ({
    section,
    dropped: false,
    bytes: serializedBytes(section.compact),
  }));
  let total = serializedBytes([header]);
  for (const entry of active) total += entry.bytes;
  for (
    let i = active.length - 1;
    total >= PACK_TOTAL_MAX_BYTES && i >= 0;
    i -= 1
  ) {
    const entry = active[i]!;
    if (entry.section.required) continue;
    entry.dropped = true;
    total -= entry.bytes;
  }
  const lines = [header];
  for (const entry of active) {
    if (entry.dropped) continue;
    for (const line of entry.section.compact) lines.push(line);
  }
  return { text: `${lines.join("\n")}\n` };
}
