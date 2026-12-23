/** Parsing the prompt top contract: definitions block, guards and tone. */

import type { GuardRegion, PromptDefinition } from "./prompt-contract-types.js";
import {
  executableLiquidSpans,
  maskLiquidBlocks,
  maskNonExecutableLiquid,
  maskRawBlocks,
} from "./prompt-guards.js";

/** Start of a top template's final definitions block. */
const DEFINITIONS_START =
  /\{%-?\s*comment\s*-?%\}\s*definitions\s*\{%-?\s*endcomment\s*-?%\}/g;
/** End of a top template's final definitions block. */
const DEFINITIONS_END =
  /\{%-?\s*comment\s*-?%\}\s*enddefinitions\s*\{%-?\s*endcomment\s*-?%\}/g;
/** One declaration line inside a definitions block. */
const DECLARATION_LINE = /^\s*-\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*=\s*(.+?)\s*$/;
/** A variable guarded by a defined check in a condition tag. */
const DEFINED_IN_TAG =
  /\b(?:not\s+)?defined\s*\(\s*["']?([A-Za-z_]\w*)["']?\s*\)|\b([A-Za-z_]\w*)\s+is\s+(?:not\s+)?(?:defined|undefined)\b|\b(?:not\s+)?defined\s+([A-Za-z_]\w*)\b/g;

/** A word shaped like a declared short name: `W`, `PENDING_SIGNAL`. */
const DEFINITION_STYLE_NAME = /^[A-Z][A-Z0-9_]*$/;
/** Liquid and `${…}` expansions inside a code span: not literal span text. */
const SPAN_EXPANSION = /\{\{.*?\}\}|\{%.*?%\}|\$\{[^}]*\}/g;
/** Splits a code span into words: `-C`, `$HOME`, `README.md` stay whole; `W/plan.md`, `i<N>`, `A..B` split. */
const SPAN_WORD_SEPARATOR = /[^A-Za-z0-9_$.-]+|\.{2,}/;

/** Parsed definitions block of one fragment. */
interface DefinitionsParse {
  /** Position the definitions block starts at, when present. */
  start?: number;
  /** Text before the definitions block start. */
  prefix: string;
  /** Inner content of the definitions block, when present. */
  content?: string;
  /** Declarations in block order. */
  declarations: PromptDefinition[];
  /** Structural problems with the block itself. */
  problems: string[];
}

/** Removes one matching pair of surrounding inline-code backticks. */
export function stripCodeTicks(value: string): string {
  let text = value.trim();
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * The default a definition declares: the literal right side, or the argument
 * of its `default:` filter. Undefined when the definition only passes a
 * render-context value through.
 */
function definitionDefault(expression: string): string | undefined {
  const clean = stripCodeTicks(expression);
  if (!clean.includes("{{") && !clean.includes("{%")) {
    return clean === "" ? undefined : clean;
  }
  const match = /\|\s*default\s*:\s*(?:"([^"]*)"|'([^']*)'|([^|}\s]+))/.exec(
    clean,
  );
  if (match === null) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

/** Declarations parsed from a definitions block's inner content. */
function parseDeclarations(content: string): {
  declarations: PromptDefinition[];
  problems: string[];
} {
  const declarations: PromptDefinition[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const match = DECLARATION_LINE.exec(line);
    if (match === null) {
      problems.push(
        `definitions block line is not "- \`NAME\` = value": ${JSON.stringify(line.slice(0, 80))}`,
      );
      continue;
    }
    const name = match[1]!;
    const expression = match[2]!;
    if (seen.has(name)) {
      problems.push(`definitions block declares "${name}" more than once`);
      continue;
    }
    seen.add(name);
    const fallback = definitionDefault(expression);
    declarations.push({
      name,
      expression,
      ...(fallback !== undefined ? { default: fallback } : {}),
    });
  }
  return { declarations, problems };
}

/**
 * Parses a fragment's definitions block. A block runs from the
 * `{% comment %}definitions{% endcomment %}` marker through its matching
 * `enddefinitions` marker and must be the final content of the template.
 */
export function parseDefinitions(text: string): DefinitionsParse {
  const scan = maskRawBlocks(text);
  const starts = [...scan.matchAll(DEFINITIONS_START)];
  const ends = [...scan.matchAll(DEFINITIONS_END)];
  if (starts.length === 0) {
    return {
      prefix: text,
      content: undefined,
      declarations: [],
      problems:
        ends.length > 0
          ? ["definitions block end marker appears without a start marker"]
          : [],
    };
  }
  const start = starts[0]!;
  const startIndex = start.index ?? 0;
  const problems: string[] = [];
  if (starts.length > 1) {
    problems.push(`has ${starts.length} definitions blocks; a top carries one`);
  }
  const end = ends.find(
    (candidate) => (candidate.index ?? 0) > startIndex + start[0].length,
  );
  if (end === undefined) {
    const content = text.slice(startIndex + start[0].length);
    const parsed = parseDeclarations(content);
    return {
      start: startIndex,
      prefix: text.slice(0, startIndex),
      content,
      declarations: parsed.declarations,
      problems: [
        ...problems,
        "definitions block is not closed by enddefinitions",
        ...parsed.problems,
      ],
    };
  }
  const contentStart = startIndex + start[0].length;
  const content = text.slice(contentStart, end.index ?? contentStart);
  const after = text.slice((end.index ?? 0) + end[0].length);
  if (after.trim() !== "") {
    problems.push("definitions block is not final: content follows it");
  }
  const parsed = parseDeclarations(content);
  return {
    start: startIndex,
    prefix: text.slice(0, startIndex),
    content,
    declarations: parsed.declarations,
    problems: [...problems, ...parsed.problems],
  };
}

/** One condition-related Liquid tag in a fragment's source. */
interface GuardTag {
  /** Tag name: `if`, `unless`, `elsif`, or `endif`. */
  kind: string;
  /** Full matched tag text. */
  text: string;
  /** Offset the tag starts at. */
  start: number;
  /** Offset just past the tag. */
  end: number;
}

/** Variable names guarded by a defined check in a condition tag. */
function guardTagNames(tagText: string): string[] {
  if (!tagText.includes("defined") && !tagText.includes("undefined")) {
    return [];
  }
  const names = new Set<string>();
  for (const match of tagText.matchAll(DEFINED_IN_TAG)) {
    const name = match[1] ?? match[2] ?? match[3];
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

/** End of the region opened by the tag at `index`, counting nested `if`/`unless` tags. */
function matchingGuardEnd(
  tags: readonly GuardTag[],
  index: number,
  textLength: number,
): number {
  let depth = 1;
  for (let j = index + 1; j < tags.length; j += 1) {
    const inner = tags[j]!;
    if (inner.kind === "if" || inner.kind === "unless") depth += 1;
    else if (inner.kind === "endif") {
      depth -= 1;
      if (depth === 0) return inner.end;
    }
  }
  return textLength;
}

/** Finds every condition-guarded region in a fragment's Liquid source. */
export function guardRegions(text: string): GuardRegion[] {
  const tagPattern = /\{%-?\s*(if|unless|elsif|endif)\b[^%]*%\}/g;
  const tags: GuardTag[] = [
    ...maskNonExecutableLiquid(text).matchAll(tagPattern),
  ].map((match) => ({
    kind: match[1]!,
    text: match[0],
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }));
  const regions: GuardRegion[] = [];
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i]!;
    if (tag.kind !== "if" && tag.kind !== "unless" && tag.kind !== "elsif") {
      continue;
    }
    const names = guardTagNames(tag.text);
    if (names.length === 0) continue;
    const regionEnd = matchingGuardEnd(tags, i, text.length);
    for (const name of names) {
      regions.push({ name, start: tag.start, end: regionEnd });
    }
  }
  return regions;
}

/** Whether an occurrence at `offset` is guarded for `name`. */
export function isGuardedAt(
  regions: readonly GuardRegion[],
  name: string,
  offset: number,
): boolean {
  return regions.some(
    (region) =>
      region.name === name && offset >= region.start && offset < region.end,
  );
}

/** Offsets where identifier `name` appears inside Liquid spans of `text`. */
export function variableOffsets(text: string, name: string): number[] {
  const pattern = new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "g");
  const offsets: number[] = [];
  for (const span of executableLiquidSpans(text)) {
    for (const match of span.text.matchAll(pattern)) {
      offsets.push(span.start + (match.index ?? 0));
    }
  }
  return offsets;
}

/** Counts `{% addendum %}` markers (with whitespace-control variants). */
export function addendumMarkerCount(text: string): number {
  return (
    maskNonExecutableLiquid(text).match(/\{%-?\s*addendum\s*-?%\}/g)?.length ??
    0
  );
}

/** Position of the first `{% addendum %}` marker, or -1. */
export function firstAddendumMarker(text: string): number {
  const match = /\{%-?\s*addendum\s*-?%\}/.exec(maskNonExecutableLiquid(text));
  return match?.index ?? -1;
}

/** A fragment's text outside raw and comment blocks, fences and HTML comments. */
function unfencedText(text: string): string {
  return maskLiquidBlocks(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

/** Prose of a fragment: code spans, fenced blocks, tags and URLs removed. */
function proseOf(text: string): string {
  return unfencedText(text)
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\{%[\s\S]*?%\}/g, " ")
    .replace(/\{\{[\s\S]*?\}\}/g, " ")
    .replace(/https?:\/\/[^\s)]+/g, " ");
}

/**
 * Short names in the inline code spans of a fragment's prose: a whole span, or
 * a word of a command, path or placeholder such as `git -C CHECKOUT log`.
 */
export function backtickedNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of unfencedText(text).matchAll(/`([^`\n]*)`/g)) {
    const literal = match[1]!.replace(SPAN_EXPANSION, " ");
    for (const part of literal.split(SPAN_WORD_SEPARATOR)) {
      const word = part.replace(/\.$/, "");
      if (DEFINITION_STYLE_NAME.test(word)) names.add(word);
    }
  }
  return names;
}

/** Tone problems in a fragment's prose, exempting declared names. */
export function toneProblems(
  text: string,
  declaredNames: ReadonlySet<string>,
): string[] {
  const prose = proseOf(text);
  const problems: string[] = [];
  const seenForbidden = new Set<string>();
  const seenAllCaps = new Set<string>();
  for (const match of prose.matchAll(/\b(must|critical)\b/gi)) {
    const word = match[1]!.toLowerCase();
    if (seenForbidden.has(word)) continue;
    seenForbidden.add(word);
    problems.push(`forbidden word "${word}"`);
  }
  for (const match of prose.matchAll(/\b[A-Z]{2,}\b/g)) {
    const word = match[0];
    if (declaredNames.has(word)) continue;
    if (seenForbidden.has(word.toLowerCase())) continue;
    if (seenAllCaps.has(word)) continue;
    seenAllCaps.add(word);
    problems.push(`ALL-CAPS prose word "${word}"`);
  }
  return problems;
}
