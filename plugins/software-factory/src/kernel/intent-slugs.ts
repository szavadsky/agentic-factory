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
  LinkedIntentSlugs,
  ResolvedGoalIntent,
} from "./intent-slugs-types.js";

/** One annotation on one line; brackets never nest or span lines. */
const ANNOTATION = /\[\[([^\[\]\n]*)\]\]/g;

/** A markdown ATX heading opens with one to six hashes. */
const HEADING = /^(#{1,6})\s/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const LEADING_ANNOTATION = /^\[\[([^\[\]\n]*)\]\]/;

/** Inline markdown link target inside parentheses. */
const LINK = /\]\(([^)\n]*)\)/g;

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

/** Clean one link target: optional `<...>`, leading `./`, and `#anchor` stripped. */
function normalizeLinkTarget(raw: string): string {
  let target = raw.trim();
  if (target.startsWith("<")) {
    const end = target.indexOf(">");
    target = (end === -1 ? target.slice(1) : target.slice(1, end)).trim();
  } else {
    target = target.split(/\s+/)[0] ?? "";
  }
  const hash = target.indexOf("#");
  if (hash !== -1) target = target.slice(0, hash);
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep the raw target when it is not valid percent-encoding.
  }
  return target.replace(/^(?:\.\/)+/, "");
}

/** `text` with inline code spans removed (spans replaced by spaces). */
function stripInlineCode(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charAt(i) !== "`") {
      out += text.charAt(i);
      i++;
      continue;
    }
    let openEnd = i;
    while (openEnd < text.length && text.charAt(openEnd) === "`") openEnd++;
    const runLen = openEnd - i;
    let closeStart = -1;
    let closeEnd = -1;
    let j = openEnd;
    while (j < text.length) {
      if (text.charAt(j) !== "`") {
        j++;
        continue;
      }
      let runEnd = j;
      while (runEnd < text.length && text.charAt(runEnd) === "`") runEnd++;
      if (runEnd - j === runLen) {
        closeStart = j;
        closeEnd = runEnd;
        break;
      }
      j = runEnd;
    }
    if (closeStart === -1) {
      out += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    out += text.slice(i, closeEnd).replace(/[^\n]/g, " ");
    i = closeEnd;
  }
  return out;
}

/**
 * `md` with fenced code blocks and inline code spans removed.
 * Inline spans crossing lines are not recognized: each line is stripped
 * separately, because index entries are single-line.
 */
function stripCode(md: string): string {
  const kept: string[] = [];
  let fenceChar: string | undefined;
  let fenceLen = 0;
  for (const line of md.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceChar !== undefined) {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed.split("").every((ch) => ch === fenceChar)
      ) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      continue;
    }
    if (fence !== null && fence[1] !== undefined) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      continue;
    }
    kept.push(line);
  }
  return kept.map(stripInlineCode).join("\n");
}

/**
 * The targets of inline markdown links `](...)` in `md`, in order and deduped.
 * Only relative `.md` targets are kept: schemes, protocol-relative or
 * root-relative paths, and pure anchors are ignored.
 */
export function intentLinkTargets(md: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const match of stripCode(md).matchAll(LINK)) {
    const target = normalizeLinkTarget(match[1] ?? "");
    if (target === "" || !target.endsWith(".md")) continue;
    if (target.startsWith("/")) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
  }
  return targets;
}

/**
 * Collects `md`'s slugs and those of the relative `.md` files it links to,
 * one level deep. Each target resolves from the source file's directory and
 * must be a regular file inside `checkout`; the source itself, duplicates,
 * and unresolved targets are skipped.
 * Linked files are read only to parse their slugs. In a split layout, the
 * `intent/` area files are kept as intent files even before they carry
 * slugs, while slugless doc links outside `intent/` — `README.md`,
 * `docs/*.md` — stay out (see `LinkedIntentSlugs.files`).
 */
export function linkedIntentSlugs(
  sourceAbs: string,
  checkout: string,
  md: string,
): LinkedIntentSlugs {
  const root = path.resolve(checkout);
  const source = path.resolve(sourceAbs);
  const dir = path.dirname(source);
  const seenFiles = new Set<string>([source]);
  const slugs = parseIntentSlugs(md);
  const seenSlugs = new Set(slugs.map((item) => item.slug));
  const files: IntentSourceFile[] = [];
  for (const target of intentLinkTargets(md)) {
    const abs = path.resolve(dir, target);
    if (seenFiles.has(abs)) continue;
    const rel = repoRel(root, abs);
    if (rel === undefined) {
      continue;
    }
    try {
      if (!fs.statSync(abs).isFile()) {
        continue;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw err;
    }
    seenFiles.add(abs);
    const linked = parseIntentSlugs(fs.readFileSync(abs, "utf8"));
    // A linked file is kept as an intent file when it bears slugs or sits
    // under `intent/`. Slug-bearing links contribute annotations wherever
    // they live, and in a split layout the `intent/` area files are part
    // of the intent tree even before they carry slugs; slugless doc links
    // outside `intent/` — `README.md`, `docs/*.md` — stay out as mere
    // references, not editable intent files.
    if (linked.length === 0 && !target.startsWith("intent/")) continue;
    files.push({ rel, abs });
    for (const item of linked) {
      if (seenSlugs.has(item.slug)) continue;
      seenSlugs.add(item.slug);
      slugs.push(item);
    }
  }
  return { slugs, files };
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

/** One heading section: its text, nesting, prose and annotation state. */
interface IntentSection {
  heading: string;
  level: number;
  parent: number | undefined;
  prose: boolean;
  annotated: boolean;
}

/** Sections are siblings when they share a parent heading and a level. */
function siblingKey(section: IntentSection): string {
  return `${section.parent ?? "root"}:${section.level}`;
}

/** Marks a section's body line as prose and, when it names one, annotated. */
function markSection(section: IntentSection, line: string): void {
  if (line.trim().length > 0) section.prose = true;
  if (namesSlug(line)) section.annotated = true;
}

/** The parent index for a heading of `level`, retiring closed ancestors. */
function parentIndex(
  ancestors: number[],
  sections: readonly IntentSection[],
  level: number,
): number | undefined {
  let parent = ancestors[ancestors.length - 1];
  while (parent !== undefined) {
    const section = sections[parent];
    if (section === undefined || section.level < level) break;
    ancestors.pop();
    parent = ancestors[ancestors.length - 1];
  }
  return parent;
}

/**
 * The intent's heading sections in order. A section runs from a heading to
 * the line before the next heading of any level; its parent is the closest
 * earlier heading of a lower level, and prose before the first heading
 * belongs to no section.
 */
function intentSections(md: string): IntentSection[] {
  const sections: IntentSection[] = [];
  const ancestors: number[] = [];
  let open: IntentSection | undefined;
  for (const line of md.split("\n")) {
    const heading = HEADING.exec(line);
    if (!heading) {
      if (open) markSection(open, line);
      continue;
    }
    if (open) sections.push(open);
    const level = (heading[1] ?? "").length;
    open = {
      heading: headingOf(line),
      level,
      parent: parentIndex(ancestors, sections, level),
      prose: false,
      annotated: namesSlug(line),
    };
    ancestors.push(sections.length);
  }
  if (open) sections.push(open);
  return sections;
}

/**
 * The heading text of every prose section that is an unannotated slice. The
 * leading H1 is the document title, never a slice; another section counts
 * only when a sibling under the same parent heading at the same level carries
 * an annotation. Title and context sections therefore stay out of the triage.
 */
export function unannotatedSections(md: string): string[] {
  const sections = intentSections(md);
  const title = sections[0]?.level === 1 ? 0 : -1;
  const annotated = new Set(
    sections.filter((section) => section.annotated).map(siblingKey),
  );
  return sections
    .filter(
      (section, index) =>
        index !== title &&
        section.prose &&
        !section.annotated &&
        annotated.has(siblingKey(section)),
    )
    .map((section) => section.heading);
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
 * that reference does not resolve. A pointer source keeps its own text; its
 * slugs include those of the relative `.md` files it links to.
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
  const checkout = opts?.checkout;
  if (checkout === undefined) {
    return {
      kind: "pointer",
      path: pointer.source.rel,
      text,
      slugs: parseIntentSlugs(text),
    };
  }
  const linked = linkedIntentSlugs(pointer.source.abs, checkout, text);
  return {
    kind: "pointer",
    path: pointer.source.rel,
    text,
    slugs: linked.slugs,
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
