/** The template inventory: every prompt fragment and the fragments it includes. */

import fs from "node:fs";
import path from "node:path";
import { Liquid } from "liquidjs";
import {
  type ComputedPromptInclude,
  includeTagNames,
  parseComputedInclude,
} from "../src/kernel/prompts.js";

/** Markdown files in `prompts/` that document the templates instead of being one. */
const DOC_FILES = new Set(["README.md", "VARIABLES.md"]);

/** One computed include tag and the fragments its pattern can name. */
export interface PromptVariants {
  include: ComputedPromptInclude;
  /** Every fragment matching the pattern's prefix and suffix, in name order. */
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

export interface PromptInventory {
  fragments: readonly PromptFragment[];
}

/** Whether `name` fills the variable span of `include`'s pattern. */
function matchesPattern(name: string, include: ComputedPromptInclude): boolean {
  return (
    name.startsWith(include.prefix) &&
    name.endsWith(include.suffix) &&
    name.length > include.prefix.length + include.suffix.length
  );
}

/** The computed include tags of `text` and their candidates among `names`. */
export function promptVariants(
  text: string,
  names: readonly string[],
): PromptVariants[] {
  const variants: PromptVariants[] = [];
  for (const raw of includeTagNames(text)) {
    const include = parseComputedInclude(raw);
    if (include === undefined) continue;
    variants.push({
      include,
      candidates: names.filter((name) => matchesPattern(name, include)),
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
  const relative = path.relative(promptsDir, file).split(path.sep).join("/");
  return relative.endsWith(".md") ? relative.slice(0, -".md".length) : relative;
}

function walkMarkdown(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkMarkdown(full));
    else if (entry.name.endsWith(".md") && !DOC_FILES.has(entry.name)) {
      found.push(full);
    }
  }
  return found.sort();
}

/**
 * Reads every template through the same strict parser the renderer uses.
 * Literal includes are structure; a computed include carries every fragment
 * its pattern can name, so a variant the turn picks stays live.
 */
export function readPromptInventory(promptsDir: string): PromptInventory {
  const root = path.resolve(promptsDir);
  if (!fs.existsSync(root)) return { fragments: [] };
  const engine = new Liquid({
    root: [root],
    extname: ".md",
    strictVariables: true,
    strictFilters: true,
  });
  const files = walkMarkdown(root);
  const names = files.map((file) => fragmentName(root, file));
  const fragments = files.map((file, index) => {
    const text = fs.readFileSync(file, "utf8");
    engine.parse(text, file);
    const raw = includeTagNames(text).map((name) =>
      name.endsWith(".md") ? name.slice(0, -".md".length) : name,
    );
    return {
      name: names[index] ?? fragmentName(root, file),
      file: path.relative(root, file).split(path.sep).join("/"),
      text,
      includes: [...new Set(raw.filter(isLiteralInclude))],
      variants: promptVariants(text, names),
    };
  });
  return { fragments };
}
