/**
 * Prompt-variable registry lint: the registry in
 * `src/kernel/prompt-var-registry.ts` defines every variable exactly once
 * with a meaning, every entry is referenced by some template fragment, and
 * every placeholder a fragment references is registered. A pattern
 * variable's non-empty sample must resolve to an existing fragment. Entry
 * templates (the `top/` templates) declare a first-line scope and use no
 * variable deeper than it.
 */

import fs from "node:fs";
import path from "node:path";
import { DECIDER_FRAGMENT_KEYS } from "../src/kernel/decider-fragments.js";
import {
  PROMPT_VARS,
  type PromptVarDef,
} from "../src/kernel/prompt-var-registry.js";
import { projectTypesFromFragmentNames } from "../src/kernel/project-types.js";
import { loadPromptLibrary } from "../src/kernel/prompts.js";
import { includedNames, readPromptInventory } from "./prompt-inventory.js";

/** Registry-internal problems: a name registered twice, or an empty meaning. */
export function registryProblems(
  registry: readonly PromptVarDef[] = PROMPT_VARS,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const entry of registry) {
    if (seen.has(entry.name)) duplicated.add(entry.name);
    seen.add(entry.name);
    if (!entry.meaning.trim()) {
      problems.push(
        `prompt var registry lint: variable "${entry.name}" has an empty meaning`,
      );
    }
  }
  for (const name of [...duplicated].sort()) {
    problems.push(
      `prompt var registry lint: variable "${name}" is registered twice`,
    );
  }
  return problems;
}

/** `name` without its leading `include/`. */
function stripIncludePrefix(name: string): string {
  return name.startsWith("include/") ? name.slice("include/".length) : name;
}

/**
 * Values a computed include variable can take, enumerated from the template
 * inventory: every candidate its pattern names, every author with a partial
 * under `include/author/<author>/`, every `include/project-type/<type>/`
 * fragment's type, every decider fragment key, and the empty value.
 */
function variantValues(
  fragmentNames: readonly string[],
  candidates: ReadonlyMap<string, Iterable<string>>,
): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  const add = (variable: string, value: string): void => {
    const set = values.get(variable) ?? new Set<string>();
    set.add(value);
    values.set(variable, set);
  };
  for (const [variable, names] of candidates) {
    add(variable, "");
    for (const name of names) add(variable, name);
  }
  for (const name of fragmentNames) {
    const relative = stripIncludePrefix(name);
    if (relative.startsWith("author/")) {
      const author = relative.slice("author/".length).split("/")[0];
      if (author) add("author", author);
    }
  }
  for (const type of projectTypesFromFragmentNames(fragmentNames)) {
    add("project_type", type);
  }
  for (const key of DECIDER_FRAGMENT_KEYS) add("signal_key", key);
  add("signal_key", "");
  return values;
}

type PromptFragment = ReturnType<
  typeof readPromptInventory
>["fragments"][number];

/**
 * Per computed include variable, the candidate values its patterns name:
 * each inventory candidate with the pattern's prefix and suffix sliced off.
 */
function candidateValues(
  fragments: readonly PromptFragment[],
): Map<string, Set<string>> {
  const candidates = new Map<string, Set<string>>();
  for (const fragment of fragments) {
    for (const variant of fragment.variants) {
      const set = candidates.get(variant.include.variable) ?? new Set<string>();
      for (const candidate of variant.candidates) {
        const relative = stripIncludePrefix(candidate);
        set.add(
          relative.slice(
            variant.include.prefix.length,
            relative.length - variant.include.suffix.length,
          ),
        );
      }
      candidates.set(variant.include.variable, set);
    }
  }
  return candidates;
}

/**
 * The `{ [variable]: value }` assignments for `fragment`'s computed includes:
 * every non-empty enumerated value whose every variant pattern resolves to a
 * fragment that exists.
 */
function variantAssignments(
  fragment: PromptFragment,
  values: ReadonlyMap<string, Set<string>>,
  byName: ReadonlySet<string>,
): Record<string, string>[] {
  const assignments: Record<string, string>[] = [];
  for (const variant of fragment.variants) {
    for (const value of values.get(variant.include.variable) ?? []) {
      if (value === "") continue;
      const resolves = fragment.variants.every((other) =>
        byName.has(
          `include/${other.include.prefix}${value}${other.include.suffix}`,
        ),
      );
      if (!resolves) continue;
      assignments.push({ [variant.include.variable]: value });
    }
  }
  return assignments;
}

/** Whether every literal include and computed variant reachable from `fragment` exists. */
function includesResolve(
  fragment: PromptFragment,
  byFragment: ReadonlyMap<string, PromptFragment>,
): boolean {
  const seen = new Set<string>();
  const stack = [fragment];
  for (
    let current = stack.pop();
    current !== undefined;
    current = stack.pop()
  ) {
    if (seen.has(current.name)) continue;
    seen.add(current.name);
    for (const name of includedNames(current)) {
      const target = byFragment.get(name);
      if (target === undefined) return false;
      stack.push(target);
    }
  }
  return true;
}

/**
 * Per fragment of `promptsDir`, every placeholder it can reference: the union
 * of `library.placeholders()` over every assignment of its computed includes,
 * following each computed include with every enumerated variant value that
 * resolves to a fragment. A fragment is enumerated on its own, so a variant
 * only some patterns resolve to (a reviewer pattern naming a fragment no
 * author turn renders) still contributes its own placeholders.
 */
function placeholdersByFragment(
  promptsDir: string,
  fragments: readonly PromptFragment[],
  fields: readonly PromptFragment[] = [],
): Map<string, Set<string>> {
  const byName = new Set(fragments.map((fragment) => fragment.name));
  const values = variantValues(
    fragments.map((fragment) => fragment.name),
    candidateValues(fragments),
  );
  const library = loadPromptLibrary({ builtinDir: promptsDir });
  const fragmentByName = new Map(
    [...fragments, ...fields].map((fragment) => [fragment.name, fragment]),
  );
  const byFragment = new Map<string, Set<string>>();
  for (const fragment of fragments) {
    // Prompt-lint reports dead includes; skip a fragment whose transitive
    // include closure is incomplete (it cannot be rendered) rather than
    // fail here.
    if (!includesResolve(fragment, fragmentByName)) continue;
    const assignments: Record<string, string>[] = [
      {},
      ...variantAssignments(fragment, values, byName),
    ];
    const names = new Set<string>();
    for (const vars of assignments) {
      for (const name of library.placeholders(fragment.name, vars)) {
        names.add(name);
      }
    }
    byFragment.set(fragment.name, names);
  }
  return byFragment;
}

/**
 * Every placeholder any fragment of `promptsDir` can reference, flattened
 * over `placeholdersByFragment`.
 */
export function usedPromptVariables(promptsDir: string): Set<string> {
  const { fragments, fields } = readPromptInventory(promptsDir);
  const used = new Set<string>();
  const placeholders = placeholdersByFragment(promptsDir, fragments, fields);
  for (const names of placeholders.values()) {
    for (const name of names) used.add(name);
  }
  return used;
}

/**
 * Every registered pattern variable whose non-empty sample does not resolve
 * to a fragment: for each include pattern of the variable, the concrete
 * `prefix + sample + suffix` (without a trailing `.md`) must name a fragment.
 */
function sampleProblems(
  fragments: readonly PromptFragment[],
  registry: readonly PromptVarDef[] = PROMPT_VARS,
): string[] {
  const patterns = new Map<
    string,
    Map<string, { prefix: string; suffix: string }>
  >();
  for (const fragment of fragments) {
    for (const variant of fragment.variants) {
      const { variable, prefix, suffix } = variant.include;
      const byPattern =
        patterns.get(variable) ??
        new Map<string, { prefix: string; suffix: string }>();
      byPattern.set(`${prefix}|${suffix}`, { prefix, suffix });
      patterns.set(variable, byPattern);
    }
  }
  const byName = new Set(fragments.map((fragment) => fragment.name));
  const problems: string[] = [];
  for (const entry of registry) {
    if (!entry.sample) continue;
    for (const { prefix, suffix } of patterns.get(entry.name)?.values() ?? []) {
      const concrete = `${prefix}${entry.sample}${suffix}`.replace(/\.md$/, "");
      if (byName.has(`include/${concrete}`)) continue;
      problems.push(
        `prompt var registry lint: variable "${entry.name}" sample "${entry.sample}" does not resolve to a fragment for include pattern "${prefix}*${suffix}" (missing "include/${concrete}")`,
      );
    }
  }
  return problems;
}

/** Scope depth of each template scope, from outermost to innermost. */
const SCOPE_ORDER: Record<string, number> = {
  launch: 0,
  goal: 1,
  iteration: 2,
  task: 3,
  turn: 4,
};

/** First-line scope declaration in an entry template. */
const SCOPE_DECLARATION =
  /\{%-?\s*comment\s*-%}\s*scope:\s*(\w+)\s*\{%-?\s*endcomment\s*-%}/;

/** The scope word an entry template declares on its first line, if any. */
function declaredScope(text: string): string | undefined {
  const firstLine = text.split("\n", 1)[0] ?? "";
  return SCOPE_DECLARATION.exec(firstLine)?.[1];
}

/** Entry templates: the `top/` fragments, and nothing else. */
function entryTemplateNames(fragments: readonly PromptFragment[]): Set<string> {
  return new Set(
    fragments
      .filter((fragment) => fragment.name.startsWith("top/"))
      .map((fragment) => fragment.name),
  );
}

/**
 * Problems with fragments that declare a first-line scope without being
 * entry templates.
 */
function misplacedScopeProblems(
  entries: ReadonlySet<string>,
  fragments: readonly PromptFragment[],
): string[] {
  const problems: string[] = [];
  for (const fragment of fragments) {
    const declared = declaredScope(fragment.text);
    if (declared !== undefined && !entries.has(fragment.name)) {
      problems.push(
        `prompt var registry lint: fragment "${fragment.name}" declares scope "${declared}" but is not an entry template`,
      );
    }
  }
  return problems;
}

/**
 * Problems with the first-line scope entry templates declare: every entry
 * template must declare one, and no variable it uses may belong to a scope
 * deeper than the declared one.
 */
function entryScopeProblems(
  root: string,
  fragments: readonly PromptFragment[],
  byFragment: Map<string, Set<string>>,
): string[] {
  const scopeOf = new Map(
    PROMPT_VARS.map((entry) => [entry.name, entry.level]),
  );
  const problems: string[] = [];
  for (const name of [...entryTemplateNames(fragments)].sort()) {
    const file = path.join(root, "prompts", `${name}.md`);
    if (!fs.existsSync(file)) continue;
    const scope = declaredScope(fs.readFileSync(file, "utf8"));
    if (scope === undefined) {
      problems.push(
        `prompt var registry lint: entry template "${name}" does not declare a first-line scope`,
      );
      continue;
    }
    const depth = SCOPE_ORDER[scope];
    if (depth === undefined) {
      problems.push(
        `prompt var registry lint: entry template "${name}" declares unknown scope "${scope}"`,
      );
      continue;
    }
    for (const variable of [...(byFragment.get(name) ?? [])].sort()) {
      const variableScope = scopeOf.get(variable);
      if (variableScope === undefined) continue;
      const variableDepth = SCOPE_ORDER[variableScope];
      if (variableDepth === undefined || variableDepth <= depth) continue;
      problems.push(
        `prompt var registry lint: entry template "${name}" declares scope "${scope}" but uses variable "${variable}" from deeper scope "${variableScope}"`,
      );
    }
  }
  problems.push(
    ...misplacedScopeProblems(entryTemplateNames(fragments), fragments),
  );
  return problems;
}

/**
 * Every prompt-variable registry problem for `root`. The registry is this
 * package's own, so a root that carries no registry source (a fixture tree)
 * has none.
 */
export function promptVarRegistryProblems(root: string): string[] {
  const promptsDir = path.join(root, "prompts");
  const carriesRegistry = fs.existsSync(
    path.join(root, "src", "kernel", "prompt-var-registry.ts"),
  );
  if (!carriesRegistry || !fs.existsSync(promptsDir)) return [];
  const { fragments, fields } = readPromptInventory(promptsDir);
  const byFragment = placeholdersByFragment(promptsDir, fragments, fields);
  const used = new Set([...byFragment.values()].flatMap((names) => [...names]));
  const registered = new Set(PROMPT_VARS.map((entry) => entry.name));
  const problems = registryProblems();
  for (const entry of PROMPT_VARS) {
    if (!used.has(entry.name)) {
      problems.push(
        `prompt var registry lint: variable "${entry.name}" is registered but no template fragment references it`,
      );
    }
  }
  for (const name of [...used].sort()) {
    if (!registered.has(name)) {
      problems.push(
        `prompt var registry lint: "${name}" is referenced by a template fragment but is not in the registry`,
      );
    }
  }
  problems.push(...sampleProblems(fragments));
  problems.push(...entryScopeProblems(root, fragments, byFragment));
  return problems;
}
