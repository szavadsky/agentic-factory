/** Template include parsing and required-variable analysis helpers. */

import type { Liquid } from "liquidjs";
import {
  guardedVariableNames,
  maskNonExecutableLiquid,
  normalizeDefinedGuards,
} from "./prompt-guards.js";
import {
  loadByIdentity,
  loadFragment,
  missingFragmentIdentity,
  normalizeIdentity,
  withSourceContext,
} from "./prompts-layers.js";
import type { ComputedPromptInclude, PromptLayer } from "./prompts-types.js";

/** Every quoted include tag name in `text`: literal and computed, in document order. */
const INCLUDE_TAG = /\{%-?\s*include\s+(?:"([^"]*)"|'([^']*)')[^%]*%\}/g;

export function includeTagNames(text: string): string[] {
  const names: string[] = [];
  for (const match of maskNonExecutableLiquid(text).matchAll(INCLUDE_TAG)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * Parses a computed include name: exactly one `{{ name }}` with a plain
 * identifier and literal prefix and suffix. Filters, expressions, two
 * variables or another brace pair are undefined; the prompt lint reports them.
 */
export function parseComputedInclude(
  name: string,
): ComputedPromptInclude | undefined {
  if (!name.includes("{{")) return undefined;
  const match = /^([^{}|]*)\{\{\s*([A-Za-z_]\w*)\s*\}\}([^{}|]*)$/.exec(name);
  if (match === null) return undefined;
  const [, prefix, variable, suffix] = match;
  if (prefix === undefined || variable === undefined || suffix === undefined) {
    return undefined;
  }
  return { name, prefix, variable, suffix };
}

function includeChildren(
  layers: readonly PromptLayer[],
  text: string,
  vars: Record<string, unknown>,
): { identity: string; text: string }[] {
  const children: { identity: string; text: string }[] = [];
  for (const included of includeTagNames(text)) {
    const parsed = parseComputedInclude(included);
    if (parsed !== undefined) {
      const raw = vars[parsed.variable];
      if (raw === undefined || raw === "") continue;
      const value = typeof raw === "string" ? raw : String(raw);
      const concrete = normalizeIdentity(
        `${parsed.prefix}${value}${parsed.suffix}`,
      );
      const identity = `include/${concrete}`;
      children.push({ identity, text: loadByIdentity(layers, identity).text });
      continue;
    }
    if (included.includes("{{") || included.includes("/../")) continue;
    const identity = `include/${normalizeIdentity(included)}`;
    children.push({ identity, text: loadByIdentity(layers, identity).text });
  }
  return children;
}

function optionalVariableNames(
  layers: readonly PromptLayer[],
  identity: string,
  text: string,
  vars: Record<string, unknown>,
): Set<string> {
  const optional = new Set<string>();
  const seen = new Set<string>();
  function visit(currentIdentity: string, currentText: string): void {
    if (seen.has(currentIdentity)) return;
    seen.add(currentIdentity);
    for (const name of guardedVariableNames(currentText)) optional.add(name);
    for (const match of maskNonExecutableLiquid(currentText).matchAll(
      /\b([A-Za-z_]\w*)\s*\|\s*default\b/g,
    ))
      if (match[1] !== undefined) optional.add(match[1]);
    for (const child of includeChildren(layers, currentText, vars)) {
      visit(child.identity, child.text);
    }
  }
  visit(identity, text);
  return optional;
}

/** The analyzer closures a prompt library renders and validates with. */
export function promptAnalyzer(
  engine: Liquid,
  layers: readonly PromptLayer[],
): {
  requiredVariables: (
    fragment: string,
    vars: Record<string, unknown>,
  ) => string[];
  requireVars: (fragment: string, vars: Record<string, unknown>) => void;
} {
  const analysisCache = new Map<
    string,
    ReturnType<typeof engine.parseAndAnalyzeSync>
  >();
  const computedCache = new Map<string, ComputedPromptInclude[]>();
  const requiredCache = new Map<string, string[]>();

  function analyzeTemplate(
    identity: string,
    text: string,
    filepath: string,
  ): ReturnType<typeof engine.parseAndAnalyzeSync> {
    const cacheKey = identity + "\0" + text;
    const cached = analysisCache.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
      const result = engine.parseAndAnalyzeSync(
        normalizeDefinedGuards(text),
        filepath,
      );
      analysisCache.set(cacheKey, result);
      return result;
    } catch (error) {
      const missing = missingFragmentIdentity((error as Error).message ?? "");
      if (missing !== undefined) {
        throw new Error(`Prompt fragment "${missing}" not found`);
      }
      throw withSourceContext(layers, identity, error);
    }
  }

  function addComputedNames(
    computedList: ComputedPromptInclude[],
    vars: Record<string, unknown>,
    seen: Set<string>,
    names: Set<string>,
  ): void {
    for (const computed of computedList) {
      names.add(computed.variable);
      const raw = vars[computed.variable];
      // A computed include the turn guards on an empty value renders no
      // fragment; the analyzer cannot see the branch, so it skips that case.
      if (raw === undefined || raw === "") continue;
      const value = typeof raw === "string" ? raw : String(raw);
      const concrete = normalizeIdentity(
        `${computed.prefix}${value}${computed.suffix}`,
      );
      for (const name of requiredVariables(
        `include/${concrete}`,
        vars,
        seen,
        false,
      )) {
        names.add(name);
      }
    }
  }

  function requiredVariables(
    fragment: string,
    vars: Record<string, unknown>,
    seen = new Set<string>(),
    topLevel = true,
  ): string[] {
    const { text, filepath, identity } = loadFragment(layers, fragment);
    if (seen.has(identity)) return [];
    seen.add(identity);
    const computed = computedInLiteralGraph(identity, text);
    let cacheKey: string | undefined;
    if (topLevel) {
      cacheKey = `${identity}\0${text}\0${computed
        .map((c) => `${c.variable}=${String(vars[c.variable] ?? "")}`)
        .join("|")}`;
      const cached = requiredCache.get(cacheKey);
      if (cached !== undefined) return [...cached];
    }
    const analysis = analyzeTemplate(identity, text, filepath);
    const names = new Set(Object.keys(analysis.globals));
    addComputedNames(computed, vars, seen, names);
    const excluded = optionalVariableNames(layers, identity, text, vars);
    const result = [...names].filter((name) => !excluded.has(name));
    if (topLevel && cacheKey !== undefined) {
      requiredCache.set(cacheKey, [...result]);
    }
    return result;
  }

  function computedInLiteralGraph(
    identity: string,
    text: string,
  ): ComputedPromptInclude[] {
    const cacheKey = identity + "\0" + text;
    const cached = computedCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const seen = new Set<string>([identity]);
    const tagNames = new Set<string>();
    const computed: ComputedPromptInclude[] = [];
    function visit(current: string): void {
      for (const included of includeTagNames(current)) {
        if (tagNames.has(included)) continue;
        tagNames.add(included);
        const parsed = parseComputedInclude(included);
        if (parsed !== undefined) {
          computed.push(parsed);
          continue;
        }
        if (included.includes("{{") || included.includes("/../")) continue;
        const child = `include/${normalizeIdentity(included)}`;
        if (seen.has(child)) continue;
        seen.add(child);
        visit(loadByIdentity(layers, child).text);
      }
    }
    visit(text);
    computedCache.set(cacheKey, computed);
    return computed;
  }
  const requireVars = (fragment: string, vars: Record<string, unknown>) => {
    const missing = requiredVariables(fragment, vars).filter(
      (v) => !(v in vars),
    );
    if (missing.length > 0) {
      throw new Error(
        `Missing required prompt variables for "${fragment}": ${missing.join(
          ", ",
        )}`,
      );
    }
  };
  return { requiredVariables, requireVars };
}
