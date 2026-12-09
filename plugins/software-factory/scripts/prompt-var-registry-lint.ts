/**
 * Prompt-variable registry lint: the registry in
 * `src/kernel/prompt-var-registry.ts` defines every variable exactly once
 * with a meaning, every entry is referenced by some template fragment, and
 * every placeholder a fragment references is registered.
 */

import fs from "node:fs";
import path from "node:path";
import { DECIDER_FRAGMENT_KEYS } from "../src/kernel/decider-fragments.js";
import {
  PROMPT_VARS,
  type PromptVarDef,
} from "../src/kernel/prompt-var-registry.js";
import { loadPromptLibrary } from "../src/kernel/prompts.js";
import { readPromptInventory } from "./prompt-inventory.js";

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
 * Every placeholder any fragment of `promptsDir` can reference: the union of
 * `library.placeholders()` over every fragment, following each computed
 * include with every enumerated variant value that resolves to a fragment.
 * A fragment is enumerated on its own, so a variant only some patterns
 * resolve to (a reviewer pattern naming a fragment no author turn renders)
 * still contributes its own placeholders.
 */
export function usedPromptVariables(promptsDir: string): Set<string> {
  const { fragments } = readPromptInventory(promptsDir);
  const byName = new Set(fragments.map((fragment) => fragment.name));
  const values = variantValues(
    fragments.map((fragment) => fragment.name),
    candidateValues(fragments),
  );
  const library = loadPromptLibrary({ builtinDir: promptsDir });
  const used = new Set<string>();
  for (const fragment of fragments) {
    const assignments: Record<string, string>[] = [
      {},
      ...variantAssignments(fragment, values, byName),
    ];
    for (const vars of assignments) {
      for (const name of library.placeholders(fragment.name, vars)) {
        used.add(name);
      }
    }
  }
  return used;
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
  const used = usedPromptVariables(promptsDir);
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
  return problems;
}
