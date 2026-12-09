/**
 * Prompt-variable lint: the generated `prompts/VARIABLES.md` is fresh, every
 * descriptor page names a template, every template is documented or reachable
 * from a documented one, and each prompt's documented variables equal the
 * placeholders it renders.
 */

import fs from "node:fs";
import path from "node:path";
import { loadPromptLibrary } from "../src/kernel/prompts.js";
import { renderPromptVariables } from "../src/kernel/prompt-vars.js";
import {
  PROMPT_VARIABLES,
  type PromptVariablesPage,
  pageVariables,
} from "../src/kernel/prompt-vars-pages.js";
import { includedNames, readPromptInventory } from "./prompt-inventory.js";

interface PromptGroup {
  prompt: string;
  author?: string;
  pages: PromptVariablesPage[];
}

/**
 * The pages a rendered prompt's placeholders must equal: every page for the
 * prompt, plus the pages of one author variant when the prompt has variants.
 */
function promptGroups(pages: readonly PromptVariablesPage[]): PromptGroup[] {
  const byPrompt = new Map<string, PromptVariablesPage[]>();
  for (const page of pages) {
    if (!page.prompt) continue;
    byPrompt.set(page.prompt, [...(byPrompt.get(page.prompt) ?? []), page]);
  }
  const groups: PromptGroup[] = [];
  for (const [prompt, list] of byPrompt) {
    const variants = [
      ...new Set(list.flatMap((page) => (page.author ? [page.author] : []))),
    ].sort();
    if (variants.length === 0) {
      groups.push({ prompt, pages: list });
      continue;
    }
    for (const author of variants) {
      groups.push({
        prompt,
        author,
        pages: list.filter((page) => !page.author || page.author === author),
      });
    }
  }
  return groups;
}

function docProblems(promptsDir: string): string[] {
  const file = path.join(promptsDir, "VARIABLES.md");
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return current === renderPromptVariables()
    ? []
    : [
        "prompt variables lint: prompts/VARIABLES.md is generated and out of date: run `bun bin/factory.ts variables --out prompts/VARIABLES.md`",
      ];
}

function pageFileProblems(promptsDir: string): string[] {
  return PROMPT_VARIABLES.filter(
    (page) => !fs.existsSync(path.join(promptsDir, page.file)),
  ).map(
    (page) =>
      `prompt variables lint: page names template "${page.file}" that does not exist`,
  );
}

/** Templates no page documents and no documented template includes. */
function undocumentedProblems(promptsDir: string): string[] {
  const { fragments } = readPromptInventory(promptsDir);
  const byName = new Map(
    fragments.map((fragment) => [fragment.name, fragment]),
  );
  const reached = new Set<string>();
  const queue = PROMPT_VARIABLES.map((page) => page.file.replace(/\.md$/, ""));
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (reached.has(name)) continue;
    reached.add(name);
    const fragment = byName.get(name);
    if (fragment !== undefined) queue.push(...includedNames(fragment));
  }
  return fragments
    .filter((fragment) => !reached.has(fragment.name))
    .map(
      (fragment) =>
        `prompt variables lint: template "${fragment.file}" is neither documented on a page nor included by a documented template; add a page to PROMPT_VARIABLES`,
    );
}

/** Each prompt's documented variables against the placeholders it renders. */
export function descriptorProblems(
  promptsDir: string,
  pages: readonly PromptVariablesPage[] = PROMPT_VARIABLES,
): string[] {
  const library = loadPromptLibrary({ builtinDir: promptsDir });
  const problems: string[] = [];
  for (const group of promptGroups(pages)) {
    const label = group.author
      ? `${group.prompt} (author: ${group.author})`
      : group.prompt;
    const documented = group.pages.flatMap((page) =>
      pageVariables(page, pages).map((variable) => variable.name),
    );
    const rendered = library.placeholders(
      group.prompt,
      group.author ? { author: group.author } : {},
    );
    for (const name of documented.filter((n) => !rendered.includes(n))) {
      problems.push(
        `prompt variables lint: ${label} documents "${name}" but never renders it`,
      );
    }
    for (const name of rendered.filter((n) => !documented.includes(n))) {
      problems.push(
        `prompt variables lint: ${label} renders "${name}" but does not document it`,
      );
    }
    if (documented.length !== new Set(documented).size) {
      problems.push(
        `prompt variables lint: ${label} documents a variable twice across its pages`,
      );
    }
  }
  return problems;
}

/**
 * Every prompt-variable problem for `root`. The descriptor is this package's
 * own, so a root that carries no descriptor source (a fixture tree) has none.
 */
export function promptVariablesProblems(root: string): string[] {
  const promptsDir = path.join(root, "prompts");
  const carriesDescriptor = fs.existsSync(
    path.join(root, "src", "kernel", "prompt-vars-pages.ts"),
  );
  if (!carriesDescriptor || !fs.existsSync(promptsDir)) return [];
  const missingPages = pageFileProblems(promptsDir);
  return [
    ...docProblems(promptsDir),
    ...missingPages,
    ...undocumentedProblems(promptsDir),
    // A page without its template cannot render, so its placeholders are moot.
    ...(missingPages.length === 0 ? descriptorProblems(promptsDir) : []),
  ];
}
