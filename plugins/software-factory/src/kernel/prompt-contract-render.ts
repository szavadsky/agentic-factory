/** Rendering helpers for contract sample renders and dry-run values. */

import type { Liquid } from "liquidjs";

import { stripCodeTicks } from "./prompt-contract-definitions.js";
import type {
  PromptDefinition,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import { normalizeDefinedGuards } from "./prompt-guards.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import type { PromptLibrary } from "./prompts-types.js";

/**
 * Launch-level variables whose value is stable per config and therefore
 * allowed before a prefix-friendly top's definitions block.
 */
export const CONFIG_STATIC_PROMPT_VARS: ReadonlySet<string> = new Set([
  "author",
  "class_types",
  "depth",
  "gate_commands",
  "gate_tiers",
  "intent_edit_rules",
  "milestone_fields",
  "multirepo_note",
  "project_type",
  "setup_command",
  "slow_gates",
  "slow_prompt_summary",
  "subagents",
  "task_frontmatter",
  "task_types",
  "threshold",
  "tiers",
  "validate_cmd",
]);

/** The deterministic sample context: every registry variable's sample. */
export function canonicalSamples(): Record<string, unknown> {
  const samples: Record<string, unknown> = {};
  for (const variable of PROMPT_VARS) samples[variable.name] = variable.sample;
  return samples;
}

/** A context with the library's defaults under `vars` (vars win). */
export function contextWith(
  library: PromptLibrary,
  vars: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  const descriptors = Object.getOwnPropertyDescriptors(library.defaults);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if ("value" in descriptor) {
      Object.defineProperty(context, key, { ...descriptor, enumerable: true });
      continue;
    }
    const get = descriptor.get;
    let ready = false;
    let memo: unknown;
    Object.defineProperty(context, key, {
      enumerable: true,
      configurable: true,
      get(): unknown {
        if (get !== undefined && !ready) {
          memo = get.call(library.defaults);
          ready = true;
        }
        return memo;
      },
      set(next: unknown): void {
        Object.defineProperty(context, key, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: next,
        });
      },
    });
  }
  for (const [key, value] of Object.entries(vars)) {
    Object.defineProperty(context, key, {
      enumerable: true,
      configurable: true,
      writable: true,
      value,
    });
  }
  return context;
}

/** A distinct sample value for the second prefix-comparison render. */
function alternateValue(value: unknown): unknown {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text === "" ? "alt" : `${text}-alt`;
}

/** Computed include values by variable across a set of fragments. */
export function computedValuesByVariable(
  fragments: Iterable<PromptFragmentInfo>,
): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  for (const fragment of fragments) {
    for (const computed of fragment.computed) {
      if (computed.values.length === 0) continue;
      const set = values.get(computed.variable) ?? new Set<string>();
      for (const value of computed.values) set.add(value);
      values.set(computed.variable, set);
    }
  }
  return values;
}

/**
 * The second sample set for the prefix comparison: every dynamic registry
 * variable gets a distinct value, while config-static values stay put and
 * computed-include variables move to another valid candidate when one exists.
 */
export function alternateSamples(
  base: Readonly<Record<string, unknown>>,
  computedValues: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, unknown> {
  const samples: Record<string, unknown> = { ...base };
  for (const variable of PROMPT_VARS) {
    const name = variable.name;
    if (CONFIG_STATIC_PROMPT_VARS.has(name)) continue;
    const current = base[name] ?? variable.sample;
    const candidates = computedValues.get(name);
    if (candidates !== undefined && candidates.size > 0) {
      const other = [...candidates].find((value) => value !== String(current));
      if (other !== undefined) {
        samples[name] = other;
        continue;
      }
    }
    samples[name] = alternateValue(current);
  }
  return samples;
}

/** Renders one declaration's expression against `context`. */
function declarationValue(
  engine: Liquid,
  declaration: PromptDefinition,
  context: Readonly<Record<string, unknown>>,
): string | undefined {
  const template = stripCodeTicks(declaration.expression);
  if (template === "") return declaration.default;
  try {
    if (!template.includes("{{") && !template.includes("{%")) {
      return template;
    }
    return engine.parseAndRenderSync(
      normalizeDefinedGuards(template),
      context as Record<string, unknown>,
    );
  } catch {
    return declaration.default;
  }
}

/** Declaration values a top injects into its render context. */
export function declarationContext(
  engine: Liquid,
  fragment: PromptFragmentInfo,
  baseVars: Readonly<Record<string, unknown>>,
  library: PromptLibrary,
): Record<string, unknown> {
  const base = contextWith(library, baseVars);
  const values: Record<string, unknown> = {};
  for (const declaration of fragment.definitions.declarations) {
    if (declaration.name in baseVars) continue;
    const value = declarationValue(engine, declaration, base);
    if (value !== undefined) values[declaration.name] = value;
  }
  return values;
}

/** Renders fragment text with the library defaults, `baseVars` and defaults. */
export function renderFragmentText(
  engine: Liquid,
  library: PromptLibrary,
  fragment: PromptFragmentInfo,
  baseVars: Readonly<Record<string, unknown>>,
  text: string = fragment.text,
): string {
  const declared = declarationContext(engine, fragment, baseVars, library);
  const context = contextWith(library, { ...declared, ...baseVars });
  return engine.parseAndRenderSync(normalizeDefinedGuards(text), context);
}
