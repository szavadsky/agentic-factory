/**
 * Shared search language for dashboard lists, usable in the server and the
 * browser bundle.
 *
 * Terms are separated by whitespace and ANDed:
 * - `field:value` or `field=value` matches a field exactly (case-insensitive);
 *   nested fields use dot paths and array fields match any element.
 * - `"quoted text"` or a bare word is a case-insensitive substring match
 *   against at least one field value.
 * - `/regex/flags` is a JavaScript regular expression evaluated against each
 *   field value separately (never against a concatenated haystack), so
 *   `/^slug$/` anchors one field's whole value. Omitting flags defaults to `i`.
 * - `field:/regex/flags` applies the same per-field regular expression to one
 *   field.
 */

import type { ParsedQuery, QueryClause } from "./search-types.js";

/** Raised for malformed query syntax; callers map it to a 400 response. */
export class QueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryError";
  }
}

/** Short syntax summary shown beside every list search box. */
export const SEARCH_HELP =
  "field:value exact field, text substring, /regex/flags per field (default i); terms are ANDed; quote values with spaces";

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const ROOTED_PATH_DIRS = new Set([
  "/tmp",
  "/var",
  "/etc",
  "/usr",
  "/home",
  "/root",
  "/opt",
  "/mnt",
  "/srv",
  "/media",
  "/run",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/private",
  "/Users",
  "/Applications",
  "/System",
  "/Volumes",
]);
const PATH_SEGMENT = /^[A-Za-z0-9._~@%+:=,-]+$/;
const REGEX_FLAGS = /^[a-z]*$/;
const DEFAULT_REGEX_FLAGS = "i";

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

function readQuoted(
  input: string,
  start: number,
): { value: string; next: number } {
  let value = "";
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') return { value, next: i + 1 };
    if (ch === "\\" && i + 1 < input.length) {
      value += input[i + 1]!;
      i += 2;
      continue;
    }
    value += ch;
    i++;
  }
  throw new QueryError('unterminated quoted text; close it with "');
}

function readRegexLiteral(
  input: string,
  start: number,
): { source: string; flags: string; next: number } {
  let source = "";
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\") {
      if (i + 1 >= input.length) {
        throw new QueryError("regular expression ends with a lone backslash");
      }
      source += `${ch}${input[i + 1]!}`;
      i += 2;
      continue;
    }
    if (ch === "/") {
      i++;
      let flags = "";
      while (i < input.length && /[A-Za-z]/.test(input[i]!)) {
        flags += input[i]!;
        i++;
      }
      if (!REGEX_FLAGS.test(flags)) {
        throw new QueryError(`invalid regular expression flags "${flags}"`);
      }
      return { source, flags, next: i };
    }
    source += ch;
    i++;
  }
  throw new QueryError(
    "unterminated regular expression; close it with / (quote text to search a slash)",
  );
}

function compileRegex(source: string, flags: string): RegExp {
  const effective = flags === "" ? DEFAULT_REGEX_FLAGS : flags;
  try {
    return new RegExp(source, effective);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new QueryError(`invalid regular expression: ${detail}`);
  }
}

function tokenText(input: string, start: number): string {
  let end = start;
  while (end < input.length && !isSpace(input[end]!)) end++;
  return input.slice(start, end);
}

function splitPathSegments(token: string): string[] {
  return token.split(/[\\/]/).filter((segment) => segment !== "");
}

function isRootedPath(token: string): boolean {
  if (!token.startsWith("/")) return false;
  const segments = splitPathSegments(token);
  if (segments.length < 2) return false;
  if (!segments.every((segment) => PATH_SEGMENT.test(segment))) return false;
  const root = segments[0]!;
  return ROOTED_PATH_DIRS.has(`/${root}`) || segments.length >= 3;
}

function isPathShaped(token: string): boolean {
  return (
    URL_SCHEME.test(token) || WINDOWS_DRIVE.test(token) || isRootedPath(token)
  );
}

function hasEscapedSlash(token: string): boolean {
  return token.includes("\\/");
}

function parseFieldClause(
  input: string,
  field: string,
  valueStart: number,
): { clause: QueryClause; next: number } {
  if (valueStart >= input.length || isSpace(input[valueStart]!)) {
    return { clause: { kind: "field", field, value: "" }, next: valueStart };
  }
  const ch = input[valueStart]!;
  if (ch === '"') {
    const quoted = readQuoted(input, valueStart);
    return {
      clause: { kind: "field", field, value: quoted.value },
      next: quoted.next,
    };
  }
  const token = tokenText(input, valueStart);
  if (isPathShaped(token) && !hasEscapedSlash(token)) {
    return {
      clause: { kind: "field", field, value: token },
      next: valueStart + token.length,
    };
  }
  if (ch === "/") {
    const literal = readRegexLiteral(input, valueStart);
    return {
      clause: {
        kind: "field_regex",
        field,
        regex: compileRegex(literal.source, literal.flags),
      },
      next: literal.next,
    };
  }
  let end = valueStart;
  while (end < input.length && !isSpace(input[end]!)) end++;
  return {
    clause: { kind: "field", field, value: input.slice(valueStart, end) },
    next: end,
  };
}

function parseAt(
  input: string,
  start: number,
): { clause: QueryClause | null; next: number } {
  const ch = input[start]!;
  if (ch === '"') {
    const quoted = readQuoted(input, start);
    return {
      clause: quoted.value === "" ? null : { kind: "text", text: quoted.value },
      next: quoted.next,
    };
  }
  const token = tokenText(input, start);
  if (URL_SCHEME.test(token) || WINDOWS_DRIVE.test(token)) {
    return {
      clause: { kind: "text", text: token },
      next: start + token.length,
    };
  }
  if (ch === "/" && isRootedPath(token) && !hasEscapedSlash(token)) {
    return {
      clause: { kind: "text", text: token },
      next: start + token.length,
    };
  }
  if (ch === "/") {
    const literal = readRegexLiteral(input, start);
    return {
      clause: {
        kind: "regex",
        regex: compileRegex(literal.source, literal.flags),
      },
      next: literal.next,
    };
  }
  let i = start;
  while (i < input.length && !isSpace(input[i]!)) {
    const current = input[i]!;
    if ((current === ":" || current === "=") && i > start) {
      const field = input.slice(start, i);
      if (FIELD_NAME.test(field)) {
        return parseFieldClause(input, field, i + 1);
      }
    }
    i++;
  }
  return {
    clause: { kind: "text", text: input.slice(start, i) },
    next: i,
  };
}

/** Parses the query string; throws QueryError on malformed syntax. */
export function parseQuery(input: string): ParsedQuery {
  const clauses: QueryClause[] = [];
  let index = 0;
  while (index < input.length) {
    while (index < input.length && isSpace(input[index]!)) index++;
    if (index >= input.length) break;
    const parsed = parseAt(input, index);
    if (parsed.clause !== null) clauses.push(parsed.clause);
    index = parsed.next;
  }
  return { clauses };
}

function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

function scalarText(value: string | number | boolean): string {
  return typeof value === "string" ? value : String(value);
}

function leafValues(value: unknown, out: string[] = []): string[] {
  if (isScalar(value)) {
    out.push(scalarText(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const entry of value) leafValues(entry, out);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) leafValues(entry, out);
  }
  return out;
}

function valuesAtField(item: unknown, field: string): string[] {
  let current: unknown = item;
  for (const part of field.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part)) return [];
      current = current[Number(part)];
    } else if (current !== null && typeof current === "object") {
      current = (current as Record<string, unknown>)[part];
    } else {
      return [];
    }
    if (current === undefined || current === null) return [];
  }
  return leafValues(current);
}

function regexTests(regex: RegExp, value: string): boolean {
  regex.lastIndex = 0;
  return regex.test(value);
}

function clauseMatches(clause: QueryClause, item: unknown): boolean {
  if (clause.kind === "field") {
    const needle = clause.value.toLowerCase();
    return valuesAtField(item, clause.field).some(
      (value) => value.toLowerCase() === needle,
    );
  }
  if (clause.kind === "field_regex") {
    return valuesAtField(item, clause.field).some((value) =>
      regexTests(clause.regex, value),
    );
  }
  const values = leafValues(item);
  if (clause.kind === "text") {
    const needle = clause.text.toLowerCase();
    return values.some((value) => value.toLowerCase().includes(needle));
  }
  return values.some((value) => regexTests(clause.regex, value));
}

/** Whether an item satisfies every clause of a parsed query. */
export function matchesQuery(item: unknown, query: ParsedQuery): boolean {
  return query.clauses.every((clause) => clauseMatches(clause, item));
}

/** Parses and applies a query string to a list, preserving input order. */
export function filterItems<T>(
  items: readonly T[],
  queryText: string | undefined,
): T[] {
  const query = parseQuery(queryText ?? "");
  if (query.clauses.length === 0) return [...items];
  return items.filter((item) => matchesQuery(item, query));
}
