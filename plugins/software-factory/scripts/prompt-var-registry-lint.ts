/**
 * Prompt-variable registry lint: the registry in
 * `src/kernel/prompt-var-registry.ts` defines every variable exactly once
 * with a meaning, every entry is referenced by some template fragment, and
 * every placeholder a fragment references is registered. A pattern
 * variable's non-empty sample must resolve to an existing fragment. Entry
 * templates declare a first-line scope and use no variable deeper than it.
 */

import fs from "node:fs";
import path from "node:path";
import { DECIDER_FRAGMENT_KEYS } from "../src/kernel/decider-fragments.js";
import {
  PROMPT_VARS,
  type PromptVarDef,
} from "../src/kernel/prompt-var-registry.js";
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

/**
 * Values a computed include variable can take, enumerated from the template
 * inventory: every candidate its pattern names, every author with a
 * `<author>-body` fragment, every `architect-<suffix>` fragment's suffix,
 * every decider fragment key, and the empty value.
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
    if (name.endsWith("-body")) {
      add("author", name.slice(0, -"-body".length));
    }
    if (name.startsWith("architect-")) {
      add("project_type", name.slice("architect-".length));
    }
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
        set.add(
          candidate.slice(
            variant.include.prefix.length,
            candidate.length - variant.include.suffix.length,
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
        byName.has(`${other.include.prefix}${value}${other.include.suffix}`),
      );
      if (!resolves) continue;
      assignments.push({ [variant.include.variable]: value });
    }
  }
  return assignments;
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
): Map<string, Set<string>> {
  const byName = new Set(fragments.map((fragment) => fragment.name));
  const values = variantValues(
    fragments.map((fragment) => fragment.name),
    candidateValues(fragments),
  );
  const library = loadPromptLibrary({ builtinDir: promptsDir });
  const byFragment = new Map<string, Set<string>>();
  for (const fragment of fragments) {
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
  const { fragments } = readPromptInventory(promptsDir);
  const used = new Set<string>();
  const placeholders = placeholdersByFragment(promptsDir, fragments);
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
export function sampleProblems(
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
      byPattern.set(`${prefix}\u0000${suffix}`, { prefix, suffix });
      patterns.set(variable, byPattern);
    }
  }
  const byName = new Set(fragments.map((fragment) => fragment.name));
  const problems: string[] = [];
  for (const entry of registry) {
    if (!entry.sample) continue;
    for (const { prefix, suffix } of patterns.get(entry.name)?.values() ?? []) {
      const concrete = `${prefix}${entry.sample}${suffix}`.replace(/\.md$/, "");
      if (byName.has(concrete)) continue;
      problems.push(
        `prompt var registry lint: variable "${entry.name}" sample "${entry.sample}" does not resolve to a fragment for include pattern "${prefix}*${suffix}" (missing "${concrete}")`,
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

/** A prompt fragment named by a `.render(...)` call. */
const RENDER_TARGET = /\.render\(\s*["']([^"']+)["']/g;

/** A prompt fragment named by a `prompt:` setting. */
const CONFIG_PROMPT = /prompt:\s*"?([A-Za-z0-9_.-]+)"?/g;

/** The scope word an entry template declares on its first line, if any. */
function declaredScope(text: string): string | undefined {
  const firstLine = text.split("\n", 1)[0] ?? "";
  return SCOPE_DECLARATION.exec(firstLine)?.[1];
}

/**
 * Every TypeScript file under `dir`, recursively. A missing directory has
 * none.
 */
function walkTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(entryPath);
    }
  }
  return files;
}

/**
 * Names of entry templates for `root`: fragments no fragment includes, every
 * fragment named by a `.render(...)` call in `src/kernel`, and every prompt
 * named by `config/process.yaml`, restricted to fragments that exist.
 */
function entryTemplateNames(
  root: string,
  fragments: readonly PromptFragment[],
): Set<string> {
  const existing = new Set(fragments.map((fragment) => fragment.name));
  const included = new Set(
    fragments.flatMap((fragment) => includedNames(fragment)),
  );
  const siblingPromptsDir = path.join(root, "..", "self-improve", "prompts");
  if (fs.existsSync(siblingPromptsDir)) {
    for (const name of readPromptInventory(siblingPromptsDir).fragments.flatMap(
      (fragment) => includedNames(fragment),
    )) {
      included.add(name);
    }
  }
  const entries = new Set<string>();
  for (const fragment of fragments) {
    if (!included.has(fragment.name)) entries.add(fragment.name);
  }
  for (const file of walkTsFiles(path.join(root, "src", "kernel"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(RENDER_TARGET)) {
      const name = match[1];
      if (name !== undefined && existing.has(name)) entries.add(name);
    }
  }
  const processConfig = path.join(root, "config", "process.yaml");
  if (fs.existsSync(processConfig)) {
    const text = fs.readFileSync(processConfig, "utf8");
    for (const match of text.matchAll(CONFIG_PROMPT)) {
      const name = match[1];
      if (name !== undefined && existing.has(name)) entries.add(name);
    }
  }
  return entries;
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
  for (const name of [...entryTemplateNames(root, fragments)].sort()) {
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
    ...misplacedScopeProblems(entryTemplateNames(root, fragments), fragments),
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
  const { fragments } = readPromptInventory(promptsDir);
  const byFragment = placeholdersByFragment(promptsDir, fragments);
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
