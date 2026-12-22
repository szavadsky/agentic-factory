/** Fragment include-edge, variable-reference, guard and syntax helpers. */

import {
  guardRegions,
  isGuardedAt,
  variableOffsets,
} from "./prompt-contract-definitions.js";
import type { ComputedIncludeEdge } from "./prompt-contract-types.js";
import {
  maskNonExecutableLiquid,
  normalizeDefinedGuards,
} from "./prompt-guards.js";
import {
  applyAddendaText,
  type createEngine,
  type effectiveFragment,
} from "./prompts-layers.js";
import { includeTagNames, parseComputedInclude } from "./prompts-library.js";

/** Declared scope comment on the fragment's first line, when present. */
export function scopeOf(text: string): string | undefined {
  const firstLine = text.split("\n", 1)[0] ?? "";
  return /\{%-?\s*comment\s*-?%\}\s*scope:\s*(\w+)\s*\{%-?\s*endcomment\s*-?%\}/.exec(
    firstLine,
  )?.[1];
}

const analysisCache = new Map<
  string,
  { variables: string[]; syntaxError?: string }
>();

/** Variables referenced in `text`, plus any Liquid parse error. */
export function referencedVariables(
  engine: ReturnType<typeof createEngine>,
  identity: string,
  text: string,
): { variables: string[]; syntaxError?: string } {
  const cached = analysisCache.get(text);
  if (cached !== undefined) {
    return {
      variables: [...cached.variables],
      ...(cached.syntaxError !== undefined
        ? { syntaxError: cached.syntaxError }
        : {}),
    };
  }
  const names = new Set<string>();
  let syntaxError: string | undefined;
  try {
    const analysis = engine.parseAndAnalyzeSync(
      normalizeDefinedGuards(text),
      identity,
      { partials: false },
    );
    for (const name of Object.keys(analysis.globals)) {
      if (name !== "env") names.add(name);
    }
  } catch (error) {
    syntaxError = (error as Error).message;
  }
  for (const tagName of includeTagNames(text)) {
    const computed = parseComputedInclude(tagName);
    if (computed !== undefined) names.add(computed.variable);
  }
  const result: { variables: string[]; syntaxError?: string } = {
    variables: [...names].sort(),
    ...(syntaxError !== undefined ? { syntaxError } : {}),
  };
  if (analysisCache.size >= 5000) {
    analysisCache.clear();
  }
  analysisCache.set(text, {
    variables: [...result.variables],
    ...(result.syntaxError !== undefined
      ? { syntaxError: result.syntaxError }
      : {}),
  });
  return result;
}

function relativeInclude(identity: string): string {
  return identity.startsWith("include/")
    ? identity.slice("include/".length)
    : identity;
}

function computedIncludeEdge(
  name: string,
  identities: readonly string[],
): { edge?: ComputedIncludeEdge; problem?: string } {
  const parsed = parseComputedInclude(name);
  if (parsed === undefined) {
    return {
      problem: `has computed include "${name}" that is not prefix{{ name }}suffix with a plain identifier`,
    };
  }
  const candidates: string[] = [];
  const values = new Set<string>();
  for (const identity of identities) {
    if (!identity.startsWith("include/")) continue;
    const relative = relativeInclude(identity);
    if (
      relative.startsWith(parsed.prefix) &&
      relative.endsWith(parsed.suffix) &&
      relative.length > parsed.prefix.length + parsed.suffix.length
    ) {
      candidates.push(identity);
      values.add(
        relative.slice(
          parsed.prefix.length,
          relative.length - parsed.suffix.length,
        ),
      );
    }
  }
  candidates.sort();
  const edge: ComputedIncludeEdge = {
    variable: parsed.variable,
    prefix: parsed.prefix,
    suffix: parsed.suffix,
    candidates,
    values: [...values].sort(),
  };
  return candidates.length === 0
    ? { edge, problem: `computed include "${name}" matches no fragment` }
    : { edge };
}

function literalIncludeTarget(
  name: string,
  all: ReadonlySet<string>,
): { target?: string; problem?: string } {
  const normalized = name.endsWith(".md") ? name.slice(0, -3) : name;
  const identity = normalized.startsWith("include/")
    ? normalized
    : `include/${normalized}`;
  return all.has(identity)
    ? { target: identity }
    : { problem: `includes "${name}" which names no fragment` };
}

/** Literal and computed include edges of one fragment's text. */
export function parseIncludeEdges(
  text: string,
  identities: readonly string[],
): {
  includes: string[];
  computed: ComputedIncludeEdge[];
  problems: string[];
} {
  const all = new Set(identities);
  const edges = new Set<string>();
  const computedMap = new Map<string, ComputedIncludeEdge>();
  const problems: string[] = [];
  const tag = /\{%-?\s*include\s+(?:"([^"]*)"|'([^']*)')[^%]*%\}/g;
  for (const match of maskNonExecutableLiquid(text).matchAll(tag)) {
    const name = match[1] ?? match[2];
    if (name === undefined) continue;
    if (name.includes("{{")) {
      const { edge, problem } = computedIncludeEdge(name, identities);
      if (problem !== undefined) problems.push(problem);
      if (edge !== undefined) {
        for (const candidate of edge.candidates) edges.add(candidate);
        const key = `${edge.variable}\0${edge.prefix}\0${edge.suffix}`;
        computedMap.set(key, edge);
      }
      continue;
    }
    const { target, problem } = literalIncludeTarget(name, all);
    if (problem !== undefined) problems.push(problem);
    else if (target !== undefined) edges.add(target);
  }
  return {
    includes: [...edges].sort(),
    computed: [...computedMap.values()],
    problems,
  };
}

/** Variables whose every occurrence in `text` sits inside a defined guard. */
export function guardedFor(
  text: string,
  variables: readonly string[],
): string[] {
  const regions = guardRegions(text);
  if (regions.length === 0) return [];
  const guarded: string[] = [];
  for (const name of variables) {
    const offsets = variableOffsets(text, name);
    if (offsets.length === 0) continue;
    if (offsets.every((offset) => isGuardedAt(regions, name, offset))) {
      guarded.push(name);
    }
  }
  return guarded.sort();
}

function syntaxErrorOf(
  engine: ReturnType<typeof createEngine>,
  identity: string,
  text: string,
): string | undefined {
  try {
    engine.parseAndAnalyzeSync(normalizeDefinedGuards(text), identity, {
      partials: false,
    });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Source file responsible for a Liquid syntax error in an effective fragment. */
export function syntaxSourceOf(
  engine: ReturnType<typeof createEngine>,
  identity: string,
  effective: NonNullable<ReturnType<typeof effectiveFragment>>,
): string | undefined {
  if (
    effective.text !== undefined &&
    syntaxErrorOf(engine, identity, effective.text) !== undefined
  ) {
    return effective.sourceFile;
  }
  for (const addendum of effective.addenda) {
    if (syntaxErrorOf(engine, identity, addendum.text) !== undefined) {
      return addendum.sourceFile;
    }
  }
  const texts = effective.addenda.map((addendum) => addendum.text);
  for (const [index, addendum] of effective.addenda.entries()) {
    const merged = applyAddendaText(
      effective.text ?? "",
      texts.slice(0, index + 1),
    );
    if (syntaxErrorOf(engine, identity, merged) !== undefined) {
      return addendum.sourceFile;
    }
  }
  return undefined;
}
