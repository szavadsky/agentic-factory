/** The template inventory: every prompt fragment and the fragments it includes. */

import fs from "node:fs";
import path from "node:path";
import { Liquid } from "liquidjs";
import { hostOs } from "../src/core/os/index.js";
import { DECIDER_FRAGMENT_KEYS } from "../src/kernel/decider-fragments.js";
import {
  projectTypesFromFragmentNames,
  validProjectTypes,
} from "../src/kernel/project-types.js";
import {
  type ComputedPromptInclude,
  includeTagNames,
  parseComputedInclude,
  registerAddendumTag,
} from "../src/kernel/prompts.js";

/** Markdown files in `prompts/` that document the templates instead of being one. */
const DOC_FILES = new Set(["README.md"]);

/** Field description files are schema prose, not prompt templates. */
const FIELD_FILES_PREFIX = "include/fields/";

/** One computed include tag and the fragments its pattern can name. */
export interface PromptVariants {
  include: ComputedPromptInclude;
  /**
   * Fragments matching the pattern's prefix and suffix, in name order. When
   * the variable's domain is known (author, project_type, signal_key), only
   * candidates whose variable value lies in that domain; unknown variables
   * keep prefix matching.
   */
  candidates: readonly string[];
}

/** One template file and the partial names it can include. */
export interface PromptFragment {
  /** Template name used by `{% include %}` and `render`, without `.md`. */
  name: string;
  /** Path relative to the prompts root, for diagnostics. */
  file: string;
  /** Raw template text. */
  text: string;
  /**
   * Literal partials this template includes, whatever branch renders. These
   * are the template's structure: a fragment here is not a role root.
   */
  includes: readonly string[];
  /**
   * Computed includes (`prefix{{ name }}suffix`), each with every candidate
   * fragment its pattern can name: the turn's value picks one of them.
   */
  variants: readonly PromptVariants[];
}

/** One addendum file and the identity it attaches to. */
interface PromptAddendum {
  /** Identity the addendum attaches to. */
  base: string;
  /** Path relative to the prompts root, for diagnostics. */
  file: string;
}

export interface PromptInventory {
  fragments: readonly PromptFragment[];
  /**
   * Field description files: rendered schema prose, not top-level template
   * roots.
   */
  fields?: readonly PromptFragment[];
  addenda?: readonly PromptAddendum[];
}

/** Every fragment in the inventory, including field files. */
export function allFragmentsOf(
  inventory: PromptInventory,
): readonly PromptFragment[] {
  return [...inventory.fragments, ...(inventory.fields ?? [])];
}

/** `name` without its leading `include/`. */
function includeRelative(name: string): string {
  return name.startsWith("include/") ? name.slice("include/".length) : name;
}

/** The identity `name` names, carrying the `include/` prefix. */
function includeIdentity(name: string): string {
  return name.startsWith("include/") ? name : `include/${name}`;
}

/** Whether `name` is an addendum file, which extends another fragment. */
function isAddendumFile(name: string): boolean {
  return name.endsWith(".addendum.md");
}

/** Whether `name` fills the variable span of `include`'s pattern. */
function matchesPattern(name: string, include: ComputedPromptInclude): boolean {
  return (
    name.startsWith(include.prefix) &&
    name.endsWith(include.suffix) &&
    name.length > include.prefix.length + include.suffix.length
  );
}

/** The author names `names` can fill, in first-seen order. */
function authorsFromNames(names: readonly string[]): string[] {
  const authors = new Set<string>();
  for (const name of names) {
    const relative = includeRelative(name);
    if (!relative.startsWith("author/")) continue;
    const author = relative.slice("author/".length).split("/")[0];
    if (author) authors.add(author);
  }
  return [...authors];
}

/** The computed include tags of `text` and their candidates among `names`. */
export function promptVariants(
  text: string,
  names: readonly string[],
  domains?: Readonly<Record<string, readonly string[]>>,
): PromptVariants[] {
  const domainCache = new Map<string, readonly string[] | undefined>();
  const domainFor = (variable: string): readonly string[] | undefined => {
    if (domainCache.has(variable)) return domainCache.get(variable);
    const override = domains?.[variable];
    let domain: readonly string[] | undefined;
    if (override !== undefined) domain = override;
    else if (variable === "author") domain = authorsFromNames(names);
    else if (variable === "signal_key") domain = DECIDER_FRAGMENT_KEYS;
    else if (variable === "project_type") {
      domain = projectTypesFromFragmentNames(names);
    }
    domainCache.set(variable, domain);
    return domain;
  };
  const variants: PromptVariants[] = [];
  for (const raw of includeTagNames(text)) {
    const include = parseComputedInclude(raw);
    if (include === undefined) continue;
    const domain = domainFor(include.variable);
    variants.push({
      include,
      candidates: names.filter((name) => {
        const relative = includeRelative(name);
        if (!matchesPattern(relative, include)) return false;
        if (domain === undefined) return true;
        const value = relative.slice(
          include.prefix.length,
          relative.length - include.suffix.length,
        );
        return domain.includes(value);
      }),
    });
  }
  return variants;
}

/** A literal include names one partial; a computed one names a pattern. */
function isLiteralInclude(name: string): boolean {
  return !name.includes("{{");
}

/** Every fragment `root` can reach, itself included, whatever branch renders. */
export function reachable(
  root: PromptFragment,
  byName: Map<string, PromptFragment>,
): PromptFragment[] {
  const seen = new Map<string, PromptFragment>();
  const stack = [root];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next.name)) continue;
    seen.set(next.name, next);
    for (const name of next.includes) {
      const child = byName.get(name);
      if (child !== undefined) stack.push(child);
    }
  }
  return [...seen.values()];
}

/** Every name `fragment` can render: literal partials plus every candidate. */
export function includedNames(fragment: PromptFragment): string[] {
  return [
    ...fragment.includes,
    ...fragment.variants.flatMap((variant) => variant.candidates),
  ];
}

function fragmentName(promptsDir: string, file: string): string {
  const relative = hostOs().repoPath(path.relative(promptsDir, file));
  return relative.endsWith(".md") ? relative.slice(0, -".md".length) : relative;
}

function walkMarkdown(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkMarkdown(full));
    else if (
      entry.name.endsWith(".md") &&
      !DOC_FILES.has(entry.name) &&
      !isAddendumFile(entry.name)
    ) {
      found.push(full);
    }
  }
  return found.sort();
}

function walkAddenda(root: string): PromptAddendum[] {
  const found: PromptAddendum[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (isAddendumFile(entry.name)) {
        const file = hostOs().repoPath(path.relative(root, full));
        found.push({ base: file.slice(0, -".addendum.md".length), file });
      }
    }
  };
  visit(root);
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Reads every template through the same strict parser the renderer uses.
 * Literal includes are structure; a computed include carries every fragment
 * its pattern can name, so a variant the turn picks stays live. Narrowed
 * domains (the project types on disk) keep only renderable variants live.
 */
export function readPromptInventory(promptsDir: string): PromptInventory {
  const root = path.resolve(promptsDir);
  if (!fs.existsSync(root)) return { fragments: [], fields: [], addenda: [] };
  const engine = new Liquid({
    root: [root],
    extname: ".md",
    strictVariables: true,
    strictFilters: true,
  });
  registerAddendumTag(engine);
  const files = walkMarkdown(root);
  const names = files.map((file) => fragmentName(root, file));
  const isFieldFile = (file: string): boolean =>
    hostOs().repoPath(path.relative(root, file)).startsWith(FIELD_FILES_PREFIX);
  const toFragment = (file: string): PromptFragment => {
    const text = fs.readFileSync(file, "utf8");
    engine.parse(text, file);
    const raw = includeTagNames(text).map((name) =>
      name.endsWith(".md") ? name.slice(0, -".md".length) : name,
    );
    return {
      name: fragmentName(root, file),
      file: hostOs().repoPath(path.relative(root, file)),
      text,
      includes: [...new Set(raw.filter(isLiteralInclude).map(includeIdentity))],
      variants: promptVariants(text, names, {
        project_type: validProjectTypes(root),
      }),
    };
  };
  const fragments = files.filter((file) => !isFieldFile(file)).map(toFragment);
  const fields = files.filter(isFieldFile).map(toFragment);
  return {
    fragments,
    fields,
    addenda: walkAddenda(root),
  };
}
