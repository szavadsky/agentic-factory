/**
 * Slug annotations in the goal intent: `[[SliceSlug]]`, or
 * `[[ctxOnly:SliceSlug]]` for context. The parsed set is what the
 * slug-footnote consumes and the slug-triage feeds; the architect's
 * delivery status is keyed by slug and validated against it.
 */
import fs from "node:fs";
import path from "node:path";
import type { ArtifactStore } from "./types.js";
import type {
  IntentSlug,
  IntentSourceFile,
  ResolvedGoalIntent,
} from "./intent-slugs-types.js";

/** One annotation on one line; brackets never nest or span lines. */
const ANNOTATION = /\[\[([^\[\]\n]*)\]\]/g;

/** A markdown ATX heading opens with one to six hashes. */
const HEADING = /^#{1,6}\s/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const LEADING_ANNOTATION = /^\[\[([^\[\]\n]*)\]\]/;

/**
 * Phrases that make a path in the goal note the intent's source rather than a
 * passing file reference. The note is prose, so the pointer is read from the
 * line that names it, never guessed from a bare path.
 */
const SOURCE_MARKER =
  /\b(source of truth|authoritative|binds?|as specified in|specified in|as per)\b/i;

/** A repo-relative path inside the goal checkout, or undefined outside it. */
export function repoRel(checkout: string, abs: string): string | undefined {
  const root = path.resolve(checkout);
  const resolvedAbs = path.resolve(abs);
  const rel = path.relative(root, resolvedAbs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel))
    return undefined;
  return rel.split(path.sep).join("/");
}

/** Backticked candidate tokens on lines that mark an intent source of truth. */
export function sourceReferenceTokens(note: string): string[] {
  const tokens: string[] = [];
  for (const line of note.split("\n")) {
    if (!SOURCE_MARKER.test(line)) continue;
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      if (match[1] !== undefined) tokens.push(match[1]);
    }
  }
  return tokens;
}

/** The regular file inside `checkout` that a backticked token names, or undefined. */
export function checkoutSourceFile(
  checkout: string,
  token: string,
): IntentSourceFile | undefined {
  const root = path.resolve(checkout);
  const raw = token.trim().replace(/^\.\//, "");
  if (raw === "" || path.isAbsolute(raw)) return undefined;
  const abs = path.resolve(root, raw);
  const rel = repoRel(root, abs);
  if (rel === undefined) return undefined;
  try {
    if (!fs.statSync(abs).isFile()) return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return { rel, abs };
}

function missingSourceReason(
  checkout: string | undefined,
  ref: string,
): string {
  if (checkout === undefined) return "no checkout directory to resolve it from";
  const root = path.resolve(checkout);
  const trimmed = ref.trim().replace(/^\.\//, "");
  if (path.isAbsolute(trimmed)) return "path escapes the repository checkout";
  const abs = path.resolve(root, trimmed);
  if (repoRel(root, abs) === undefined)
    return "path escapes the repository checkout";
  try {
    return fs.statSync(abs).isFile() ? "unresolvable source" : "not a file";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return "file does not exist";
    throw err;
  }
}

function resolvePointerReference(
  note: string,
  checkout?: string,
):
  | { kind: "none" }
  | { kind: "resolved"; source: IntentSourceFile }
  | { kind: "missing"; ref: string; reason: string } {
  const tokens = sourceReferenceTokens(note);
  if (tokens.length === 0) return { kind: "none" };
  if (checkout !== undefined) {
    for (const token of tokens) {
      const found = checkoutSourceFile(checkout, token);
      if (found !== undefined) return { kind: "resolved", source: found };
    }
  }
  // Only treat an unresolved token as a file reference when it looks like a
  // path or file name, so backticked identifiers in prose are not misread.
  const ref = tokens.find((token) => /[./\\]/.test(token.trim()))?.trim();
  if (ref === undefined) return { kind: "none" };
  return { kind: "missing", ref, reason: missingSourceReason(checkout, ref) };
}

/** The heading's text: hashes and annotations out, whitespace settled. */
function headingOf(line: string): string {
  const text = line.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, "");
  return text
    .replace(/\[\[[^\[\]\n]*\]\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every slug the intent annotates, in order, first occurrence wins. A repeated
 * annotation keeps its first heading and ctxOnly flag; an empty annotation
 * names no slug.
 */
export function parseIntentSlugs(md: string): IntentSlug[] {
  const found: IntentSlug[] = [];
  const seen = new Set<string>();
  let heading = "";
  for (const line of md.split("\n")) {
    const isHeading = HEADING.test(line);
    if (isHeading) heading = headingOf(line);
    const raws = isHeading
      ? [...line.matchAll(ANNOTATION)].map((match) => match[1] ?? "")
      : leadingAnnotations(line);
    for (const raw of raws) {
      const ctxOnly = raw.startsWith("ctxOnly:");
      const slug = (ctxOnly ? raw.slice("ctxOnly:".length) : raw).trim();
      if (slug.length === 0 || seen.has(slug)) continue;
      seen.add(slug);
      found.push({ slug, ctxOnly, heading });
    }
  }
  return found;
}

/**
 * The annotations that open a source line, after optional indent and list
 * marker. A `[[Slug]]` later in the text is a grammar mention, not a
 * deliverable.
 */
function leadingAnnotations(line: string): string[] {
  const raws: string[] = [];
  let rest = line.replace(LIST_MARKER, "").trimStart();
  for (
    let m = LEADING_ANNOTATION.exec(rest);
    m;
    m = LEADING_ANNOTATION.exec(rest)
  ) {
    raws.push(m[1] ?? "");
    rest = rest.slice(m[0].length).trimStart();
  }
  return raws;
}

/**
 * The heading text of every section that is a slice yet carries no
 * annotation. A section runs from a heading to the line before the next
 * heading of any level; it is a slice when it has non-blank prose, and it is
 * annotated when its heading or body names a slug. Prose before the first
 * heading belongs to no section.
 */
export function unannotatedSections(md: string): string[] {
  const unannotated: string[] = [];
  let open: { heading: string; prose: boolean; annotated: boolean } | undefined;
  const close = (): void => {
    if (open?.prose && !open.annotated) unannotated.push(open.heading);
  };
  for (const line of md.split("\n")) {
    if (HEADING.test(line)) {
      close();
      open = { heading: headingOf(line), prose: false, annotated: false };
    } else if (open && line.trim().length > 0) {
      open.prose = true;
    }
    if (open && namesSlug(line)) open.annotated = true;
  }
  close();
  return unannotated;
}

/** Whether the line carries an annotation that names a slug. */
function namesSlug(line: string): boolean {
  for (const match of line.matchAll(ANNOTATION)) {
    const raw = match[1] ?? "";
    const slug = raw.startsWith("ctxOnly:")
      ? raw.slice("ctxOnly:".length)
      : raw;
    if (slug.trim().length > 0) return true;
  }
  return false;
}

/**
 * Resolves the goal's intent and its parsed slug annotations. An inline
 * annotated `intent.md` keeps its own content; an unannotated pointer note
 * resolves its named repo source inside `checkout` and fails explicitly when
 * that reference does not resolve.
 */
export async function resolveGoalIntent(
  store: ArtifactStore,
  opts?: { checkout?: string },
): Promise<ResolvedGoalIntent> {
  const md = await store.readFile("intent.md");
  if (md === null) return { kind: "absent" };
  const inlineSlugs = parseIntentSlugs(md);
  if (inlineSlugs.length > 0) {
    return { kind: "inline", path: "intent.md", text: md, slugs: inlineSlugs };
  }
  const pointer = resolvePointerReference(md, opts?.checkout);
  if (pointer.kind === "none") {
    return { kind: "inline", path: "intent.md", text: md, slugs: [] };
  }
  if (pointer.kind === "missing") {
    return {
      kind: "missing-source",
      ref: pointer.ref,
      reason: pointer.reason,
    };
  }
  const text = fs.readFileSync(pointer.source.abs, "utf8");
  return {
    kind: "pointer",
    path: pointer.source.rel,
    text,
    slugs: parseIntentSlugs(text),
  };
}

/**
 * The intent's text with its annotations removed and its whitespace settled:
 * two intents with the same prose differ only in which slugs they annotate.
 * The slug-triage turn must leave this unchanged — it adds annotations in
 * place, never words.
 */
export function intentProse(md: string): string {
  return md
    .split("\n")
    .map((line) =>
      line
        .replace(/\[\[[^\[\]\n]*\]\]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
