/**
 * Liquid guard syntax for optional variables: `defined(<variable>)` and its
 * negation, `not defined(<variable>)`, are rewritten to nil comparisons so
 * the strict LiquidJS engine can parse and render guarded branches.
 */

import type { LiquidSpan } from "./prompt-contract-types.js";

/** A `defined(<variable>)` guard (optionally negated) for a simple identifier. */
const DEFINED_GUARD =
  /\b(not\s+)?defined\s*\(\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*\)/g;

/** Variable names guarded by a defined check in executable Liquid of `text`. */
export function definedGuardNames(text: string): Set<string> {
  const names = new Set<string>();
  const executable = maskNonExecutableLiquid(text);
  for (const match of executable.matchAll(DEFINED_GUARD)) {
    const name = match[2];
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** A Liquid output or tag token. */
const LIQUID_TOKEN = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;

type LiquidBlockKind = "raw" | "comment";

function blockOpenKind(token: string): LiquidBlockKind | undefined {
  const match = /^\{%-?\s*(raw|comment)\b/.exec(token);
  return match?.[1] as LiquidBlockKind | undefined;
}

function blockCloseKind(token: string): LiquidBlockKind | undefined {
  const match = /^\{%-?\s*(endraw|endcomment)\b/.exec(token);
  if (match?.[1] === "endraw") return "raw";
  if (match?.[1] === "endcomment") return "comment";
  return undefined;
}

interface OpenBlock {
  kind: LiquidBlockKind;
  depth: number;
}

/** Whether `token` closes `block`; `comment` nests, as in Liquid. */
function closesBlock(block: OpenBlock, token: string): boolean {
  if (blockCloseKind(token) === block.kind) block.depth -= 1;
  else if (block.kind === "comment" && blockOpenKind(token) === "comment") {
    block.depth += 1;
  }
  return block.depth === 0;
}

function isInlineComment(token: string): boolean {
  return /^\{%-?\s*#/.test(token);
}

/**
 * Liquid tag and output spans that actually execute: raw and comment block
 * bodies, inline comment tags and plain text are excluded.
 */
export function executableLiquidSpans(text: string): LiquidSpan[] {
  const spans: LiquidSpan[] = [];
  let skip: OpenBlock | undefined;
  for (const match of text.matchAll(LIQUID_TOKEN)) {
    const start = match.index ?? 0;
    const token = match[0];
    const isTag = token.startsWith("{%");
    if (skip !== undefined) {
      if (closesBlock(skip, token)) skip = undefined;
      continue;
    }
    if (isTag) {
      const kind = blockOpenKind(token);
      if (kind !== undefined) {
        skip = { kind, depth: 1 };
        continue;
      }
      if (isInlineComment(token)) continue;
    }
    spans.push({ start, end: start + token.length, text: token });
  }
  return spans;
}

/**
 * Spans of Liquid raw/comment blocks, opening tag through closing tag; an
 * unclosed block runs to the end of the text.
 */
export function liquidBlockSpans(
  text: string,
  kinds: ReadonlySet<LiquidBlockKind> = new Set(["raw", "comment"]),
): LiquidSpan[] {
  const spans: LiquidSpan[] = [];
  let open: (OpenBlock & { start: number }) | undefined;
  for (const match of text.matchAll(LIQUID_TOKEN)) {
    const start = match.index ?? 0;
    const token = match[0];
    if (open !== undefined) {
      if (closesBlock(open, token)) {
        const end = start + token.length;
        spans.push({
          start: open.start,
          end,
          text: text.slice(open.start, end),
        });
        open = undefined;
      }
      continue;
    }
    if (!token.startsWith("{%")) continue;
    const kind = blockOpenKind(token);
    if (kind !== undefined && kinds.has(kind)) open = { kind, start, depth: 1 };
  }
  if (open !== undefined) {
    spans.push({
      start: open.start,
      end: text.length,
      text: text.slice(open.start),
    });
  }
  return spans;
}

function blankSpans(text: string, spans: readonly LiquidSpan[]): string {
  if (spans.length === 0) return text;
  const chars = text.split("");
  for (const span of spans) {
    for (let index = span.start; index < span.end; index += 1) {
      const char = chars[index];
      if (char !== "\n" && char !== "\r") chars[index] = " ";
    }
  }
  return chars.join("");
}

/** Blanks raw/comment block bodies; everything else keeps its offsets. */
export function maskLiquidBlocks(text: string): string {
  return blankSpans(text, liquidBlockSpans(text));
}

/** Blanks raw blocks only; comment tags stay readable for definitions markers. */
export function maskRawBlocks(text: string): string {
  return blankSpans(text, liquidBlockSpans(text, new Set(["raw"])));
}

/** Blanks everything outside executable Liquid, preserving offsets and newlines. */
export function maskNonExecutableLiquid(text: string): string {
  const spans = executableLiquidSpans(text);
  if (spans.length === 0)
    return blankSpans(text, [{ start: 0, end: text.length, text }]);
  const chars = text.split("");
  const blank = (from: number, to: number): void => {
    for (let index = from; index < to; index += 1) {
      const char = chars[index];
      if (char !== "\n" && char !== "\r") chars[index] = " ";
    }
  };
  let cursor = 0;
  for (const span of spans) {
    blank(cursor, span.start);
    cursor = span.end;
  }
  blank(cursor, text.length);
  return chars.join("");
}

/** Rewrites defined guards inside one executable Liquid span. */
function normalizeGuardSpan(tag: string): string {
  return tag.replace(
    DEFINED_GUARD,
    (_match, not: string | undefined, name: string) =>
      `${name} ${not ? "==" : "!="} nil`,
  );
}

/**
 * Rewrites defined guards to Liquid's nil comparison: `defined(<variable>)`
 * becomes `<variable> != nil`, so a guard holds exactly when the variable is
 * defined, even when its value is falsy. `not defined(<variable>)` becomes
 * `<variable> == nil`. Only executable Liquid spans are rewritten; literal
 * prose, raw blocks and comments stay byte-for-byte intact.
 */
export function normalizeDefinedGuards(text: string): string {
  const spans = executableLiquidSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += normalizeGuardSpan(span.text);
    cursor = span.end;
  }
  return out + text.slice(cursor);
}
