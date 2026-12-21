/** Prompt lint: dead fragments, copied paragraphs, template structure and provenance cues, across the package and sibling self-improve prompts. */

import fs from "node:fs";
import path from "node:path";
import {
  allFragmentsOf,
  includedNames,
  type PromptFragment,
  type PromptInventory,
  readPromptInventory,
} from "./prompt-inventory.js";
import {
  provenanceProblems,
  type PromptInventorySource,
} from "./prompt-provenance-lint.js";
import { TURN_HEADING, structureProblems } from "./prompt-structure-lint.js";
import {
  includeTagNames,
  parseComputedInclude,
} from "../src/kernel/prompts.js";
import { kernelSchemaFileNames } from "../src/kernel/schemas.js";
import { walkFiles } from "../src/core/files.js";

/** Shorter paragraphs are headings or list glue, not duplicated prose. */
const MIN_PARAGRAPH_WORDS = 5;
const PREVIEW_CHARS = 60;
/** Unigram-plus-bigram Dice similarity at which two paragraphs count as duplicated. */
const DUPLICATE_THRESHOLD = 0.8;
const PROMPT_KEY =
  /\b(?:prompt|unfinishedPrompt|repairPrompt)\s*:\s*["']?([A-Za-z0-9_./-]+)/g;

/** A template's prose paragraphs, without fenced code, Liquid tags, headings or the turn block. */
function paragraphs(fragment: PromptFragment): string[] {
  const beforeTurn = fragment.text.split(TURN_HEADING)[0] ?? "";
  const text = beforeTurn
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\{%[\s\S]*?%\}/g, "");
  const found: string[] = [];
  for (const chunk of text.split(/\n\s*\n+/)) {
    const lines = chunk
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    const paragraph = lines.join(" ").replace(/\s+/g, " ").trim();
    if (paragraph.split(/\s+/).length >= MIN_PARAGRAPH_WORDS) {
      found.push(paragraph);
    }
  }
  return found;
}

function preview(paragraph: string): string {
  return paragraph.length > PREVIEW_CHARS
    ? `${paragraph.slice(0, PREVIEW_CHARS - 3)}...`
    : paragraph;
}

interface Paragraph {
  file: string;
  text: string;
  words: string[];
  counts: Map<string, number>;
  bigrams: string[];
  bigramCounts: Map<string, number>;
}

function wordCounts(words: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of words) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

function bigramsOf(words: readonly string[]): string[] {
  const bigrams: string[] = [];
  for (let i = 0; i < words.length - 1; i += 1) {
    bigrams.push(`${words[i]} ${words[i + 1]}`);
  }
  return bigrams;
}

function paragraphOf(fragment: PromptFragment, text: string): Paragraph {
  const words = text.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
  const bigrams = bigramsOf(words);
  return {
    file: fragment.file,
    text,
    words,
    counts: wordCounts(words),
    bigrams,
    bigramCounts: wordCounts(bigrams),
  };
}

/** Unigram-plus-bigram Dice; identical text scores 1. */
function dice(a: Map<string, number>, b: Map<string, number>): number {
  let total = 0;
  let overlap = 0;
  for (const [token, count] of a) {
    total += count;
    overlap += Math.min(count, b.get(token) ?? 0);
  }
  for (const count of b.values()) total += count;
  return total === 0 ? 1 : (2 * overlap) / total;
}

function similarity(a: Paragraph, b: Paragraph): number {
  if (a.bigrams.length === 0 || b.bigrams.length === 0)
    return dice(a.counts, b.counts);
  return (dice(a.counts, b.counts) + dice(a.bigramCounts, b.bigramCounts)) / 2;
}

/** A paragraph duplicated or reworded across two different template files. */
function duplicateProblems(inventory: PromptInventory): string[] {
  const entries: Paragraph[] = [];
  for (const fragment of inventory.fragments) {
    for (const text of [...new Set(paragraphs(fragment))]) {
      entries.push(paragraphOf(fragment, text));
    }
  }
  const problems: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      if (a === undefined || b === undefined || a.file === b.file) continue;
      const score = similarity(a, b);
      if (score < DUPLICATE_THRESHOLD) continue;
      const percent = Math.round(score * 100);
      problems.push(
        `prompt lint: duplicated paragraph across ${a.file} and ${b.file} (${percent}%): "${preview(a.text)}"`,
      );
    }
  }
  return problems;
}

function quotedReference(text: string, name: string): boolean {
  return (
    text.includes(`"${name}"`) ||
    text.includes(`'${name}'`) ||
    text.includes(`\`${name}\``)
  );
}

/** Prompt names a config file names as a step's prompt or repair ask. */
function configReferences(root: string, names: readonly string[]): string[] {
  const known = new Set(names);
  const found = new Set<string>();
  const files = walkFiles(path.join(root, "config"), (file) =>
    /\.(?:ya?ml|json)$/i.test(file),
  );
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(PROMPT_KEY)) {
      const name = match[1];
      if (name === undefined) continue;
      if (known.has(name)) found.add(name);
      for (const candidate of [`top/initial/${name}`, `top/messages/${name}`]) {
        if (known.has(candidate)) found.add(candidate);
      }
    }
  }
  return [...found];
}

/** Prompt names code or tests name as a rendered template. */
function sourceReferences(
  root: string,
  names: readonly string[],
  dirs: readonly string[],
): string[] {
  const found = new Set<string>();
  for (const dir of dirs) {
    const files = walkFiles(path.join(root, dir), (file) =>
      file.endsWith(".ts"),
    );
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const name of names) {
        const bare = name.startsWith("top/")
          ? name.slice(name.lastIndexOf("/") + 1)
          : undefined;
        if (
          quotedReference(text, name) ||
          (bare !== undefined && quotedReference(text, bare))
        ) {
          found.add(name);
        }
      }
    }
  }
  return [...found];
}

/** Bare names under `top/initial/` and `top/messages/`. */
function entryNames(names: readonly string[]): Set<string> {
  const entries = new Set<string>();
  for (const name of names) {
    if (name.startsWith("top/initial/"))
      entries.add(name.slice("top/initial/".length));
    else if (name.startsWith("top/messages/"))
      entries.add(name.slice("top/messages/".length));
  }
  return entries;
}

/**
 * Every `top/` name, dropping `top/resumed/` names with no `top/initial/` or
 * `top/messages/` entry counterpart.
 */
function topLiveSeeds(names: readonly string[]): Set<string> {
  const entries = entryNames(names);
  const seeds = new Set<string>();
  for (const name of names) {
    if (!name.startsWith("top/")) continue;
    if (
      name.startsWith("top/resumed/") &&
      !entries.has(name.slice("top/resumed/".length))
    )
      continue;
    seeds.add(name);
  }
  return seeds;
}

/** Templates a config, source or test names, across every root. */
function referencedNames(
  roots: readonly string[],
  names: readonly string[],
): Set<string> {
  const found = new Set<string>();
  for (const root of roots) {
    for (const name of configReferences(root, names)) found.add(name);
    for (const name of sourceReferences(root, names, ["src", "test"]))
      found.add(name);
  }
  return found;
}

/** Breadth-first closure of includes reachable from the seeds. */
function liveClosure(
  seeds: Iterable<string>,
  byName: ReadonlyMap<string, PromptFragment>,
): Set<string> {
  const live = new Set(seeds);
  const queue = [...live];
  for (let i = 0; i < queue.length; i += 1) {
    const name = queue[i];
    if (name === undefined) continue;
    const fragment = byName.get(name);
    if (!fragment) continue;
    for (const include of includedNames(fragment)) {
      if (!live.has(include)) {
        live.add(include);
        queue.push(include);
      }
    }
  }
  return live;
}

/**
 * Liveness starts at entry templates and named references: every `top/`
 * fragment, plus any template a config, source or test names. A
 * `top/resumed/` fragment is only an entry when a `top/initial/` or
 * `top/messages/` fragment of the same name exists. Includes carry
 * conditional branches and computed author partials, so a runtime-only include
 * is live.
 */
function orphanProblems(
  roots: readonly string[],
  inventory: PromptInventory,
): string[] {
  const allFragments = allFragmentsOf(inventory);
  const names = allFragments.map((fragment) => fragment.name);
  const byName = new Map(
    allFragments.map((fragment) => [fragment.name, fragment] as const),
  );
  const seeds = new Set([
    ...topLiveSeeds(names),
    ...referencedNames(roots, names),
    ...(inventory.fields ?? []).map((fragment) => fragment.name),
  ]);
  const live = liveClosure(seeds, byName);
  const deadIncludes: string[] = [];
  for (const fragment of allFragments) {
    for (const include of fragment.includes) {
      if (!byName.has(include)) {
        deadIncludes.push(
          `prompt lint: ${fragment.file} includes "${include}" which names no fragment`,
        );
      }
    }
  }
  return [
    ...deadIncludes,
    ...inventory.fragments
      .filter((fragment) => !live.has(fragment.name))
      .map(
        (fragment) =>
          `prompt lint: orphan fragment "${fragment.name}" is not referenced by any prompt, config, src, or test`,
      ),
  ];
}

/** Sibling self-improve prompts beside this package's own. */
export function siblingPromptsDir(root: string): string {
  return path.join(path.dirname(path.resolve(root)), "self-improve", "prompts");
}

/** The path sibling files report and allowlist under. */
const SIBLING_LABEL = "plugins/self-improve/prompts";

/**
 * The failure when a package under `plugins/` ships without the sibling
 * prompts, so a move cannot drop their coverage silently. A bare export
 * outside the plugins layout has no sibling and stays silent.
 */
function missingSiblingProblem(
  root: string,
  sibDir: string,
): string | undefined {
  if (fs.existsSync(sibDir)) return undefined;
  if (path.basename(path.dirname(path.resolve(root))) !== "plugins") {
    return undefined;
  }
  return `prompt lint: sibling prompts missing at ${sibDir}; restore ${SIBLING_LABEL} so its coverage holds`;
}

/**
 * A computed include must be exactly prefix{{ name }}suffix with a plain
 * identifier, and its pattern must name at least one fragment.
 */
function computedIncludeProblems(inventory: PromptInventory): string[] {
  const names = allFragmentsOf(inventory).map((fragment) => fragment.name);
  const problems: string[] = [];
  for (const fragment of allFragmentsOf(inventory)) {
    for (const name of includeTagNames(fragment.text)) {
      if (!name.includes("{{")) continue;
      const computed = parseComputedInclude(name);
      if (computed === undefined) {
        problems.push(
          `prompt lint: ${fragment.file} has computed include "${name}" that is not prefix{{ name }}suffix with a plain identifier`,
        );
        continue;
      }
      const matched = names.some((fragmentName) => {
        const candidate = fragmentName.startsWith("include/")
          ? fragmentName.slice("include/".length)
          : fragmentName;
        return (
          candidate.startsWith(computed.prefix) &&
          candidate.endsWith(computed.suffix) &&
          candidate.length > computed.prefix.length + computed.suffix.length
        );
      });
      if (!matched) {
        problems.push(
          `prompt lint: ${fragment.file} computed include "${name}" matches no fragment`,
        );
      }
    }
  }
  return problems;
}

/** `{{ schemas_dir }}/<name>.schema.json`, whitespace-tolerant on both sides of the slash. */
const SCHEMA_FILE_REFERENCE =
  /\{\{-?\s*schemas_dir\s*-?\}\}\s*\/\s*([A-Za-z0-9_.-]+\.schema\.json)/g;

/**
 * A template that names a schema file under `{{ schemas_dir }}` must name one
 * the kernel writes: the generic artifacts plus every narrowed outcome
 * contract.
 */
function schemaReferenceProblems(inventory: PromptInventory): string[] {
  const written = new Set(kernelSchemaFileNames());
  const problems: string[] = [];
  for (const fragment of inventory.fragments) {
    for (const match of fragment.text.matchAll(SCHEMA_FILE_REFERENCE)) {
      const file = match[1];
      if (file === undefined) continue;
      if (written.has(file)) continue;
      problems.push(
        `prompt lint: ${fragment.file} names schema file "${file}" under schemas_dir, which the kernel does not write`,
      );
    }
  }
  return problems;
}

/** A bare top name defined under both `top/initial/` and `top/messages/`, or a resumed name with no entry counterpart, in one layer. */
function duplicateTopProblems(inventory: PromptInventory): string[] {
  const initial = new Set<string>();
  const messages = new Set<string>();
  const resumed = new Set<string>();
  for (const fragment of inventory.fragments) {
    if (fragment.name.startsWith("top/initial/"))
      initial.add(fragment.name.slice("top/initial/".length));
    else if (fragment.name.startsWith("top/messages/"))
      messages.add(fragment.name.slice("top/messages/".length));
    else if (fragment.name.startsWith("top/resumed/"))
      resumed.add(fragment.name.slice("top/resumed/".length));
  }
  const problems: string[] = [];
  for (const name of [...initial].filter((name) => messages.has(name)).sort()) {
    problems.push(
      `prompt lint: top prompt "${name}" is defined in both top/initial/${name}.md and top/messages/${name}.md in one prompts layer`,
    );
  }
  for (const name of [...resumed]
    .filter((name) => !initial.has(name) && !messages.has(name))
    .sort()) {
    problems.push(
      `prompt lint: top prompt "${name}" is defined in top/resumed/${name}.md with no top/initial/${name}.md or top/messages/${name}.md counterpart in one prompts layer`,
    );
  }
  return problems;
}

/** Addendum placement errors: a base in no layer, or more than one marker in a base. */
function addendumProblems(sources: readonly PromptInventorySource[]): string[] {
  const bases = new Set<string>();
  for (const { inventory } of sources) {
    for (const fragment of allFragmentsOf(inventory)) bases.add(fragment.name);
  }
  const problems: string[] = [];
  for (const { label, inventory } of sources) {
    for (const addendum of inventory.addenda ?? []) {
      if (!bases.has(addendum.base)) {
        problems.push(
          `prompt lint: orphan addendum "${label}/${addendum.file}" has no base template "${addendum.base}" in any layer`,
        );
      }
    }
    for (const fragment of allFragmentsOf(inventory)) {
      const markers =
        fragment.text.match(/\{%-?\s*addendum\s*-?%\}/g)?.length ?? 0;
      if (markers > 1) {
        problems.push(
          `prompt lint: ${label}/${fragment.file} has ${markers} {% addendum %} markers; a template may place its addenda at most once`,
        );
      }
    }
  }
  return problems;
}

/** Every prompt problem the lint gate reports, in one list. */
export function promptProblems(
  root: string,
  siblingDirOverride?: string,
): string[] {
  const promptsDir = path.join(root, "prompts");
  const besideDir = siblingPromptsDir(root);
  const sibDir = siblingDirOverride ?? besideDir;
  const hasFactory = fs.existsSync(promptsDir);
  const hasSib = fs.existsSync(sibDir);
  const missingProblem = missingSiblingProblem(root, besideDir);
  if (!hasFactory && !hasSib) {
    return missingProblem === undefined ? [] : [missingProblem];
  }
  let factoryInventory: PromptInventory = { fragments: [], fields: [] };
  let sibInventory: PromptInventory = { fragments: [], fields: [] };
  try {
    if (hasFactory) factoryInventory = readPromptInventory(promptsDir);
    if (hasSib) sibInventory = readPromptInventory(sibDir);
  } catch (error) {
    return [`prompt lint: ${(error as Error).message}`];
  }
  const roots = hasSib ? [root, path.dirname(sibDir)] : [root];
  const merged: PromptInventory = {
    fragments: [...factoryInventory.fragments, ...sibInventory.fragments],
    fields: (factoryInventory.fields ?? []).concat(sibInventory.fields ?? []),
  };
  const provenance: PromptInventorySource[] = [
    { label: "prompts", inventory: factoryInventory },
  ];
  if (hasSib)
    provenance.push({ label: SIBLING_LABEL, inventory: sibInventory });
  return [
    ...(missingProblem === undefined ? [] : [missingProblem]),
    ...duplicateProblems(factoryInventory),
    ...(hasSib ? duplicateProblems(sibInventory) : []),
    ...structureProblems(factoryInventory),
    ...(hasSib ? structureProblems(sibInventory) : []),
    ...computedIncludeProblems(factoryInventory),
    ...(hasSib ? computedIncludeProblems(sibInventory) : []),
    ...schemaReferenceProblems(factoryInventory),
    ...(hasSib ? schemaReferenceProblems(sibInventory) : []),
    ...provenanceProblems(provenance, root),
    ...(hasFactory ? duplicateTopProblems(factoryInventory) : []),
    ...(hasSib ? duplicateTopProblems(sibInventory) : []),
    ...addendumProblems(provenance),
    ...orphanProblems(roots, merged),
  ];
}
