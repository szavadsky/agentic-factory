/** UTF-8 byte budgets, compact forwarded previews and section selection. */

import type {
  ContextPackInput,
  ForwardedConcern,
  PackSection,
} from "./types.js";

/** Expanded section ceiling; a section at or over this collapses to summary+pointer. */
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

/** Whole-render ceiling; optional expansions collapse before required cues. */
export const PACK_TOTAL_MAX_BYTES = 32 * 1024;

/** Sections a pack with status data never pastes: one summary line plus a path. */
export const PACK_SUMMARY_ONLY_SECTIONS: ReadonlySet<PackSection> = new Set([
  "assessment",
  "planReview",
  "codeMap",
  "parked",
  "debts",
  "spikeProposals",
]);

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

/** Whether infra renders whole without the preparer listing it. */
export function autoFullInfra(
  section: string,
  input: ContextPackInput,
): boolean {
  return (
    section === "infra" &&
    Boolean(
      input.cicdConcern ||
        (input.cicdOrphanedSkips && input.cicdOrphanedSkips.length > 0) ||
        (input.cicdCoalesced && input.cicdCoalesced.length > 0),
    )
  );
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

/** One forwarded concern line, exactly as the expanded forwarded section prints it. */
export function forwardedLine(
  concern: ForwardedConcern,
  held: readonly string[],
): string {
  const repeats =
    concern.occurrences && concern.occurrences > 1
      ? ` x${concern.occurrences}`
      : "";
  const holds =
    held.length > 0 ? ` · holds ${[...held].sort().join(", ")}` : "";
  const decision = concern.reason ? ` · decision: ${concern.reason}` : "";
  return `- [${concern.calibration}/${concern.kind}]${repeats} ${concern.text}${
    concern.evidence ? ` (${concern.evidence})` : ""
  }${holds}${decision} — ${concern.source}`;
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
  const truncated =
    text.truncated ||
    (evidence?.truncated ?? false) ||
    (reason?.truncated ?? false) ||
    source.truncated;
  const evidencePart = evidence ? ` (${evidence.text})` : "";
  const decisionPart = reason ? ` · decision: ${reason.text}` : "";
  const pointer = truncated
    ? ` — ${forwardedExactEntryPointer(concern.id, dataPath)}`
    : "";
  return `- [${concern.calibration}/${concern.kind}]${repeats} \`${concern.id}\` ${text.text}${evidencePart}${holds}${decisionPart} — ${source.text}${pointer}`;
}

interface ForwardedBoundsOptions {
  heading: string;
  summary: string;
  dataPath?: string;
  wantsFull: boolean;
}

interface ForwardedBounds {
  full?: readonly string[];
  preview?: readonly string[];
  previewIds: string[];
  allIds: string[];
}

function buildForwardedFull(
  concerns: readonly ForwardedConcern[],
  heldBy: ReadonlyMap<string, readonly string[]>,
  heading: string,
): string[] | undefined {
  const lines = ["", heading];
  let bytes = serializedBytes(lines);
  for (const concern of concerns) {
    const line = forwardedLine(concern, heldBy.get(concern.id) ?? []);
    const added = lineBytes(line);
    if (bytes + added >= PACK_SECTION_MAX_BYTES) {
      return undefined;
    }
    lines.push(line);
    bytes += added;
  }
  return lines;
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
 * Builds the bounded forwarded inventory: exact full lines when selected and
 * under the section cap, else a stable-order preview carrying concrete ids.
 */
export function boundForwarded(
  concerns: readonly ForwardedConcern[],
  heldBy: ReadonlyMap<string, readonly string[]>,
  opts: ForwardedBoundsOptions,
): ForwardedBounds {
  const allIds = concerns.map((concern) => concern.id);
  if (concerns.length === 0) return { previewIds: [], allIds };
  const full = opts.wantsFull
    ? buildForwardedFull(concerns, heldBy, opts.heading)
    : undefined;
  if (!opts.dataPath) {
    return full ? { full, previewIds: [], allIds } : { previewIds: [], allIds };
  }
  const { preview, previewIds } = buildForwardedPreview(
    concerns,
    heldBy,
    opts.heading,
    opts.summary,
    opts.dataPath,
    allIds,
  );
  return full
    ? { full, preview, previewIds, allIds }
    : { preview, previewIds, allIds };
}

interface PackSectionBlock {
  key: string;
  /** Full lines when selected and under the section cap. */
  full?: readonly string[];
  /** Collapsed/summary block that is always reserved before expansions. */
  compact: readonly string[];
  /** Required cues are never dropped and expand before optional sections. */
  required?: boolean;
}

/**
 * Builds the forwarded section block: undefined when there are no forwarded
 * concerns, otherwise the preview (or full lines) as the required compact block.
 */
export function forwardedBlock(
  count: number,
  forwarded: ForwardedBounds,
): PackSectionBlock | undefined {
  if (count === 0) return undefined;
  if (!forwarded.preview && !forwarded.full) {
    throw new Error(
      "collapsed pack section `forwarded` needs the status data path",
    );
  }
  return {
    key: "forwarded",
    ...(forwarded.full ? { full: forwarded.full } : {}),
    compact: forwarded.preview ?? forwarded.full!,
    required: true,
  };
}

interface BoundedPack {
  text: string;
  fullSelected: ReadonlySet<string>;
}

interface ActiveBlock {
  block: readonly string[];
  bytes: number;
  full: boolean;
}

interface SectionBlockOptions {
  sections: readonly PackSection[];
  requested: ReadonlySet<string>;
  dataPath?: string;
  prebuilt?: ReadonlyMap<string, PackSectionBlock>;
  requiredKeys: readonly string[];
  autoFull: (section: PackSection) => boolean;
  full: (section: PackSection) => readonly string[];
  compact: (section: PackSection, dataPath: string) => readonly string[];
}

function chooseSectionCompact(
  opts: SectionBlockOptions,
  section: PackSection,
  full: readonly string[],
  fullAllowed: boolean,
): readonly string[] {
  if (opts.dataPath) return opts.compact(section, opts.dataPath);
  if (!fullAllowed) {
    throw new Error(
      `collapsed pack section \`${section}\` needs the status data path`,
    );
  }
  return full;
}

function makeSectionBlock(
  opts: SectionBlockOptions,
  section: PackSection,
): PackSectionBlock | undefined {
  const full = opts.full(section);
  if (full.length === 0) return undefined;
  const fullAllowed =
    (opts.requested.has(section) || opts.autoFull(section)) &&
    !(opts.dataPath && PACK_SUMMARY_ONLY_SECTIONS.has(section)) &&
    serializedBytes(full) < PACK_SECTION_MAX_BYTES;
  const compact = chooseSectionCompact(opts, section, full, fullAllowed);
  return {
    key: section,
    ...(fullAllowed ? { full } : {}),
    compact,
    required: opts.requiredKeys.includes(section),
  };
}

export function boundedSections(opts: SectionBlockOptions): PackSectionBlock[] {
  const blocks: PackSectionBlock[] = [];
  for (const section of opts.sections) {
    const ready = opts.prebuilt?.get(section);
    if (ready) {
      blocks.push(ready);
      continue;
    }
    const block = makeSectionBlock(opts, section);
    if (block) blocks.push(block);
  }
  return blocks;
}

function buildBaseline(
  header: string,
  sections: readonly PackSectionBlock[],
): { active: Map<string, ActiveBlock>; total: number } {
  const active = new Map<string, ActiveBlock>();
  let total = serializedBytes([header]);
  for (const section of sections) {
    const bytes = serializedBytes(section.compact);
    active.set(section.key, { block: section.compact, bytes, full: false });
    total += bytes;
  }
  return { active, total };
}

function dropOptionalOverflow(
  total: number,
  sections: readonly PackSectionBlock[],
  active: Map<string, ActiveBlock>,
): number {
  let remaining = total;
  for (
    let i = sections.length - 1;
    remaining >= PACK_TOTAL_MAX_BYTES && i >= 0;
    i -= 1
  ) {
    const section = sections[i]!;
    if (section.required) continue;
    const current = active.get(section.key);
    if (!current) continue;
    remaining -= current.bytes;
    active.delete(section.key);
  }
  return remaining;
}

function upgradeSection(
  section: PackSectionBlock,
  active: Map<string, ActiveBlock>,
  total: number,
): number {
  if (!section.full) return total;
  const current = active.get(section.key);
  if (!current || current.full) return total;
  const fullBytes = serializedBytes(section.full);
  if (fullBytes >= PACK_SECTION_MAX_BYTES) return total;
  const delta = fullBytes - current.bytes;
  if (total + delta >= PACK_TOTAL_MAX_BYTES) return total;
  active.set(section.key, {
    block: section.full,
    bytes: fullBytes,
    full: true,
  });
  return total + delta;
}

function upgradePass(
  sections: readonly PackSectionBlock[],
  active: Map<string, ActiveBlock>,
  total: number,
  required: boolean,
): number {
  let remaining = total;
  for (const section of sections) {
    if (Boolean(section.required) !== required) continue;
    remaining = upgradeSection(section, active, remaining);
  }
  return remaining;
}

function assembleChosen(
  header: string,
  sections: readonly PackSectionBlock[],
  active: Map<string, ActiveBlock>,
): { lines: string[]; fullSelected: Set<string> } {
  const lines = [header];
  const fullSelected = new Set<string>();
  for (const section of sections) {
    const chosen = active.get(section.key);
    if (!chosen) continue;
    if (chosen.full) fullSelected.add(section.key);
    for (const line of chosen.block) lines.push(line);
  }
  return { lines, fullSelected };
}

/**
 * Selects full or compact blocks under the per-section and total byte caps.
 * Required compact blocks are reserved first; optional blocks collapse, and
 * are dropped only if the compact floor itself would exceed the total cap.
 */
export function assembleBoundedPack(
  header: string,
  sections: readonly PackSectionBlock[],
): BoundedPack {
  const { active, total } = buildBaseline(header, sections);
  const afterDrop = dropOptionalOverflow(total, sections, active);
  const afterRequired = upgradePass(sections, active, afterDrop, true);
  upgradePass(sections, active, afterRequired, false);
  const { lines, fullSelected } = assembleChosen(header, sections, active);
  return { text: `${lines.join("\n")}\n`, fullSelected };
}
