/**
 * Liquid guard syntax for optional variables: `defined(X)` / `X is defined`
 * are rewritten to nil comparisons so the strict LiquidJS engine can parse
 * and render guarded branches.
 */

import type { LiquidSpan } from "./prompt-contract-types.js";

/** A `defined(<variable>)` call used as a guard in a template condition. */
const DEFINED_CALL =
  /\bdefined\s*\(\s*["']?([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*|\[[^\]]+\])*)["']?\s*\)/g;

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

function isInlineComment(token: string): boolean {
  return /^\{%-?\s*#/.test(token);
}

/**
 * Liquid tag and output spans that actually execute: raw and comment block
 * bodies, inline comment tags and plain text are excluded.
 */
export function executableLiquidSpans(text: string): LiquidSpan[] {
  const spans: LiquidSpan[] = [];
  let skip: LiquidBlockKind | undefined;
  for (const match of text.matchAll(LIQUID_TOKEN)) {
    const start = match.index ?? 0;
    const token = match[0];
    const isTag = token.startsWith("{%");
    if (skip !== undefined) {
      if (isTag && blockCloseKind(token) === skip) skip = undefined;
      continue;
    }
    if (isTag) {
      const kind = blockOpenKind(token);
      if (kind !== undefined) {
        skip = kind;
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
  let open: { kind: LiquidBlockKind; start: number } | undefined;
  for (const match of text.matchAll(LIQUID_TOKEN)) {
    const start = match.index ?? 0;
    const token = match[0];
    if (open !== undefined) {
      if (token.startsWith("{%") && blockCloseKind(token) === open.kind) {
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
    if (kind !== undefined && kinds.has(kind)) open = { kind, start };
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
  const variable = String.raw`[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[[^\]]+\])*`;
  const quoted = `["']?(${variable})["']?`;
  const guard = (name: string, defined: boolean): string =>
    `${name} ${defined ? "!=" : "=="} nil`;
  const comparison = (name: string, operator: string, value: string): string =>
    guard(
      name,
      (value === "true") === (operator === "==" || operator === "==="),
    );
  const normalized = tag
    .replace(
      new RegExp(String.raw`\bnot\s+defined\s*\(\s*${quoted}\s*\)`, "g"),
      (_match, name: string) => guard(name, false),
    )
    .replace(
      new RegExp(String.raw`(?<![!<>=])!\s*defined\s*\(\s*${quoted}\s*\)`, "g"),
      (_match, name: string) => guard(name, false),
    )
    .replace(
      new RegExp(
        String.raw`\bdefined\s*\(\s*${quoted}\s*\)\s*(==|===|!=|!==)\s*(true|false)\b`,
        "g",
      ),
      (_match, name: string, operator: string, value: string) =>
        comparison(name, operator, value),
    )
    .replace(
      new RegExp(
        String.raw`\b(true|false)\s*(==|===|!=|!==)\s*defined\s*\(\s*${quoted}\s*\)`,
        "g",
      ),
      (_match, value: string, operator: string, name: string) =>
        comparison(name, operator, value),
    )
    .replace(
      new RegExp(
        String.raw`\bdefined\s*\(\s*${quoted}\s*\)\s+is\s+(true|false)\b`,
        "g",
      ),
      (_match, name: string, value: string) => guard(name, value === "true"),
    )
    .replace(new RegExp(DEFINED_CALL.source, "g"), (_match, name: string) =>
      guard(name, true),
    );
  return normalized.replace(
    /\{%-?\s*(?:if|elsif|unless|when)\b[^%]*?-?%\}/g,
    (condition) =>
      condition.replace(
        new RegExp(
          String.raw`\b(${variable})\s+is\s+not\s+undefined\b|\b(${variable})\s+is\s+not\s+defined\b|\b(${variable})\s+is\s+undefined\b|\b(${variable})\s+is\s+defined\b|\bnot\s+defined\s+(${variable})\b|\bdefined\s+(${variable})\b`,
          "g",
        ),
        (
          _match,
          notUndefined: string | undefined,
          notDefined: string | undefined,
          undefinedName: string | undefined,
          definedName: string | undefined,
          notBare: string | undefined,
          bare: string | undefined,
        ) =>
          guard(
            (notUndefined ??
              notDefined ??
              undefinedName ??
              definedName ??
              notBare ??
              bare) as string,
            notUndefined !== undefined ||
              definedName !== undefined ||
              bare !== undefined,
          ),
      ),
  );
}

/**
 * Rewrites defined guards to Liquid's nil comparison: `defined(<variable>)`
 * (and `<variable> is defined` in a condition tag) becomes
 * `<variable> != nil`, so a guard holds exactly when the variable is defined,
 * even when its value is falsy. Negated guards become `== nil`. Only
 * executable Liquid spans are rewritten; literal prose, raw blocks and
 * comments stay byte-for-byte intact.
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

/** Variable names guarded by a defined check in executable Liquid of `text`. */
export function guardedVariableNames(text: string): Set<string> {
  const names = new Set<string>();
  const executable = maskNonExecutableLiquid(text);
  for (const match of executable.matchAll(
    /\b(?:not\s+)?defined\s*\(\s*["']?([A-Za-z_]\w*)["']?\s*\)/g,
  )) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  for (const match of executable.matchAll(
    /\b([A-Za-z_]\w*)\s+is\s+(?:not\s+)?(?:defined|undefined)\b/g,
  )) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  for (const match of executable.matchAll(
    /\b(?:not\s+)?defined\s+([A-Za-z_]\w*)\b/g,
  )) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return names;
}
