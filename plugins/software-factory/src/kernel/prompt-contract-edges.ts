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
  normalizeIdentity,
} from "./prompts-layers.js";
import type { ComputedPromptInclude } from "./prompts-types.js";

/** Every quoted include tag name in `text`: literal and computed, in document order. */
const INCLUDE_TAG = /\{%-?\s*include\s+(?:"([^"]*)"|'([^']*)')[^%]*%\}/g;

/** An include tag given a constant, which is never a fragment name. */
const CONSTANT_INCLUDE =
  /\{%-?\s*include\s+(-?\d[\w.]*|true|false|nil|null|empty|blank)(?![\w.])/;

/** A `{% liquid %}` tag, whose lines are tags without delimiters. */
const LIQUID_TAG = /\{%-?\s*liquid\b([\s\S]*?)-?%\}/g;

/** The executable Liquid of `text`, with every include delimited. */
function includeSource(text: string): string {
  return maskNonExecutableLiquid(text).replace(
    LIQUID_TAG,
    (_tag, body: string) => liquidTagIncludes(body),
  );
}

/**
 * The include lines of a `{% liquid %}` body that execute, delimited. `#`
 * lines and the bodies of `comment` (which nests) and `raw` do not.
 */
function liquidTagIncludes(body: string): string {
  const includes: string[] = [];
  let raw = false;
  let comments = 0;
  for (const [, line, tag] of body.matchAll(/^[ \t]*((\w+).*)$/gm)) {
    if (raw) raw = tag !== "endraw";
    else if (tag === "comment") comments += 1;
    else if (comments > 0) comments -= tag === "endcomment" ? 1 : 0;
    else if (tag === "raw") raw = true;
    else if (tag === "include") includes.push(`{% ${line} %}`);
  }
  return includes.join("\n");
}

export function includeTagNames(text: string): string[] {
  const names: string[] = [];
  for (const match of includeSource(text).matchAll(INCLUDE_TAG)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * Parses a computed include name: exactly one `{{ name }}` with a plain
 * identifier and literal prefix and suffix. Filters, expressions, two
 * variables or another brace pair are undefined; the contract check reports them.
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

interface VariableAnalysis {
  variables: string[];
  syntaxError?: string;
}

const analysisCache = new Map<string, VariableAnalysis>();

function addGlobals(
  names: Set<string>,
  globals: Record<string, unknown>,
): void {
  for (const name of Object.keys(globals)) {
    if (name !== "env") names.add(name);
  }
}

/** Liquid does not analyze a quoted include name, itself a template. */
function addIncludeNameVariables(
  engine: ReturnType<typeof createEngine>,
  text: string,
  names: Set<string>,
): void {
  for (const name of includeTagNames(text)) {
    if (!name.includes("{")) continue;
    addGlobals(
      names,
      engine.parseAndAnalyzeSync(name, undefined, { partials: false }).globals,
    );
  }
}

/**
 * Variables referenced in `text`, plus any Liquid parse error. Includes are
 * not followed here; the model's include edges carry them.
 */
export function referencedVariables(
  engine: ReturnType<typeof createEngine>,
  identity: string,
  text: string,
): VariableAnalysis {
  const cacheKey = `${identity}\0${text}`;
  const cached = analysisCache.get(cacheKey);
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
    addGlobals(
      names,
      engine.parseAndAnalyzeSync(normalizeDefinedGuards(text), identity, {
        partials: false,
      }).globals,
    );
    addIncludeNameVariables(engine, text, names);
  } catch (error) {
    syntaxError = (error as Error).message;
  }
  const result: VariableAnalysis = {
    variables: [...names].sort(),
    ...(syntaxError !== undefined ? { syntaxError } : {}),
  };
  if (analysisCache.size >= 5000) analysisCache.clear();
  analysisCache.set(cacheKey, result);
  return {
    variables: [...result.variables],
    ...(result.syntaxError !== undefined
      ? { syntaxError: result.syntaxError }
      : {}),
  };
}

function relativeInclude(identity: string): string {
  return identity.startsWith("include/")
    ? identity.slice("include/".length)
    : identity;
}

/**
 * The first include in `text` no variable value can satisfy: a constant, or a
 * computed name whose literal start and end no fragment carries.
 */
export function deadInclude(
  text: string,
  identities: readonly string[],
): string | undefined {
  const constant = CONSTANT_INCLUDE.exec(includeSource(text))?.[1];
  if (constant !== undefined) return constant;
  const name = includeTagNames(text).find((candidate) => {
    if (!candidate.includes("{")) return false;
    const prefix = candidate.slice(0, candidate.indexOf("{"));
    const suffix = candidate.slice(candidate.lastIndexOf("}") + 1);
    return !identities.some((identity) => {
      if (!identity.startsWith("include/")) return false;
      const relative = relativeInclude(identity);
      return (
        relative.startsWith(prefix) &&
        relative.endsWith(suffix) &&
        relative.length > prefix.length + suffix.length
      );
    });
  });
  return name === undefined ? undefined : `"${name}"`;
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
): { target?: string; identity: string; problem?: string } {
  const normalized = normalizeIdentity(name);
  const identity = normalized.startsWith("include/")
    ? normalized
    : `include/${normalized}`;
  return all.has(identity)
    ? { target: identity, identity }
    : { identity, problem: `includes "${name}" which names no fragment` };
}

/** Literal and computed include edges of one fragment's text. */
export function parseIncludeEdges(
  text: string,
  identities: readonly string[],
): {
  includes: string[];
  literalIncludes: string[];
  computed: ComputedIncludeEdge[];
  problems: string[];
  missing: string[];
} {
  const all = new Set(identities);
  const edges = new Set<string>();
  const literal = new Set<string>();
  const computedMap = new Map<string, ComputedIncludeEdge>();
  const problems: string[] = [];
  const missing: string[] = [];
  for (const name of includeTagNames(text)) {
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
    const { target, identity, problem } = literalIncludeTarget(name, all);
    if (problem !== undefined) {
      problems.push(problem);
      if (!missing.includes(identity)) missing.push(identity);
    } else if (target !== undefined) {
      edges.add(target);
      literal.add(target);
    }
  }
  return {
    includes: [...edges].sort(),
    literalIncludes: [...literal].sort(),
    computed: [...computedMap.values()],
    problems,
    missing,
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
  return referencedVariables(engine, identity, text).syntaxError;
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
