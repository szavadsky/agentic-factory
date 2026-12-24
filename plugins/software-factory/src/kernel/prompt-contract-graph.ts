/** The prompt tree model: identity list, include graph, chains and variables. */

import fs from "node:fs";
import path from "node:path";
import {
  definitionsStart,
  firstAddendumMarker,
  parseDefinitions,
} from "./prompt-contract-definitions.js";
import {
  guardedFor,
  parseIncludeEdges,
  referencedVariables,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import type {
  DefinitionsParse,
  FragmentAddendum,
  FragmentIncludeProblem,
  IncludeContract,
  PromptContractModel,
  PromptContractModelOptions,
  PromptFragmentInfo,
  PromptTopVariant,
  TopContract,
} from "./prompt-contract-types.js";
import { definedGuardNames, maskNonExecutableLiquid } from "./prompt-guards.js";
import {
  applyAddendaText,
  createEngine,
  effectiveFragment,
  effectiveText,
  layerDir,
} from "./prompts-layers.js";
import { matchesPromptSuffix, walkMarkdownFiles } from "./prompts-layout.js";
import type { PromptLayer } from "./prompts-types.js";

const TOP_PREFIXES: readonly [string, PromptTopVariant][] = [
  ["top/initial/", "initial"],
  ["top/resumed-denovo/", "resumed-denovo"],
  ["top/resumed/", "resumed"],
  ["top/messages/", "message"],
];

/** Variant folder and bare agent name for a top identity, when it is one. */
export function topIdentityInfo(
  identity: string,
): { variant: PromptTopVariant; agent: string } | undefined {
  for (const [prefix, variant] of TOP_PREFIXES) {
    if (identity.startsWith(prefix)) {
      const agent = identity.slice(prefix.length);
      if (agent !== "" && !agent.includes("/")) return { variant, agent };
    }
  }
  return undefined;
}

function isFieldIdentity(identity: string): boolean {
  return identity.startsWith("include/fields/");
}

/** Effective fragments: the parsed top/includes of a layer stack. */
function fragmentKind(identity: string): "top" | "include" | "field" | "other" {
  if (topIdentityInfo(identity) !== undefined) return "top";
  if (isFieldIdentity(identity)) return "field";
  if (identity.startsWith("include/")) return "include";
  return "other";
}

function isPromptTextIdentity(identity: string): boolean {
  return (
    !identity.endsWith(".addendum") &&
    path.posix.basename(identity) !== "README"
  );
}

function isPromptFileName(rel: string): boolean {
  return (
    !matchesPromptSuffix(rel, ".addendum.md") &&
    path.posix.basename(rel) !== "README.md"
  );
}

/** Prompt identities one layer supplies (base files only, no addenda). */
export function layerIdentities(layer: PromptLayer): string[] {
  const found = new Set<string>();
  for (const identity of Object.keys(layer.texts ?? {})) {
    if (isPromptTextIdentity(identity)) found.add(identity);
  }
  const dir = layerDir(layer);
  if (dir !== undefined && fs.existsSync(dir)) {
    for (const file of walkMarkdownFiles(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      if (isPromptFileName(rel)) found.add(rel.slice(0, -3));
    }
  }
  return [...found].sort();
}

/** Every prompt identity any layer supplies, sorted. */
export function promptIdentities(layers: readonly PromptLayer[]): string[] {
  const found = new Set<string>();
  for (const layer of layers) {
    for (const identity of layerIdentities(layer)) found.add(identity);
  }
  return [...found].sort();
}

const DEFAULT_FILTER = /\b([A-Za-z_]\w*)\s*\|\s*default\b/g;

/** Names carrying a `| default` filter in executable Liquid of `text`. */
function defaultedNames(text: string): string[] {
  const names: string[] = [];
  for (const match of maskNonExecutableLiquid(text).matchAll(DEFAULT_FILTER)) {
    if (match[1] !== undefined) names.push(match[1]);
  }
  return names;
}

function optionalNames(text: string, content: string): string[] {
  return [
    ...new Set([
      ...definedGuardNames(text),
      ...definedGuardNames(content),
      ...defaultedNames(text),
      ...defaultedNames(content),
    ]),
  ].sort();
}

function buildFragment(
  engine: ReturnType<typeof createEngine>,
  layers: readonly PromptLayer[],
  identity: string,
  identities: readonly string[],
): PromptFragmentInfo | undefined {
  const effective = effectiveFragment(layers, identity);
  if (effective === undefined || effective.text === undefined) return undefined;
  const base = effective.text;
  const text = applyAddendaText(base, effective.addenda);
  const top = topIdentityInfo(identity);
  const kind = fragmentKind(identity);
  const definitions: DefinitionsParse = parseDefinitions(text, (name) =>
    effectiveText(layers, `include/${name}`),
  );
  const bodyText =
    definitions.start !== undefined ? text.slice(0, definitions.start) : text;
  const body = referencedVariables(engine, identity, bodyText);
  const inner =
    definitions.content === undefined
      ? { variables: [] as string[], syntaxError: undefined }
      : referencedVariables(engine, identity, definitions.content);
  const variables = [
    ...new Set([...body.variables, ...inner.variables]),
  ].sort();
  const edges = parseIncludeEdges(bodyText, identities);
  const textEdges =
    definitions.start === undefined
      ? edges
      : parseIncludeEdges(text, identities);
  const includeProblems: FragmentIncludeProblem[] = edges.problems.map(
    (problem) => {
      const source = effective.addenda.find((addendum) =>
        parseIncludeEdges(addendum.text, identities).problems.includes(problem),
      );
      return {
        message: problem,
        ...(source?.sourceFile !== undefined
          ? { sourceFile: source.sourceFile }
          : {}),
      };
    },
  );
  const syntaxSource =
    body.syntaxError !== undefined
      ? syntaxSourceOf(engine, identity, effective)
      : undefined;
  const addenda: FragmentAddendum[] = effective.addenda.map((addendum) => ({
    text: addendum.text,
    ...(addendum.sourceFile !== undefined
      ? { sourceFile: addendum.sourceFile }
      : {}),
    ...(addendum.layerIndex !== undefined
      ? { layerIndex: addendum.layerIndex }
      : {}),
  }));
  const content = definitions.content ?? "";
  const missingIncludes = [
    ...new Set([...textEdges.missing, ...definitions.missing]),
  ];
  return {
    identity,
    kind,
    ...(top !== undefined ? { variant: top.variant, agent: top.agent } : {}),
    text,
    base,
    ...(effective.sourceFile !== undefined
      ? { sourceFile: effective.sourceFile }
      : {}),
    addenda,
    definitions,
    ...(body.syntaxError !== undefined
      ? { syntaxError: body.syntaxError }
      : {}),
    ...(syntaxSource !== undefined ? { syntaxSource } : {}),
    ...(inner.syntaxError !== undefined
      ? { definitionSyntaxError: inner.syntaxError }
      : {}),
    variables,
    bodyVariables: body.variables,
    definitionVariables: inner.variables,
    guarded: guardedFor(bodyText, body.variables),
    includes: edges.includes,
    literalIncludes: textEdges.literalIncludes,
    computed: edges.computed,
    textComputed: textEdges.computed,
    includeProblems,
    optional: optionalNames(text, content),
    missingIncludes,
  };
}

function buildChains(
  roots: readonly string[],
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
): Map<string, string[]> {
  const chains = new Map<string, string[]>();
  for (const root of roots) {
    const seen = new Set<string>([root]);
    const order: string[] = [root];
    for (let i = 0; i < order.length; i += 1) {
      const current = fragments.get(order[i]!);
      if (current === undefined) continue;
      for (const next of current.includes) {
        if (seen.has(next)) continue;
        seen.add(next);
        order.push(next);
      }
    }
    chains.set(root, order);
  }
  return chains;
}

function definedNamesFor(
  root: string,
  chains: ReadonlyMap<string, string[]>,
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
): Set<string> {
  const names = new Set<string>();
  for (const chainIdentity of chains.get(root) ?? []) {
    const fragment = fragments.get(chainIdentity);
    for (const declaration of fragment?.definitions.declarations ?? []) {
      names.add(declaration.name);
    }
  }
  return names;
}

function topContracts(
  roots: readonly string[],
  chains: ReadonlyMap<string, string[]>,
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
): TopContract[] {
  return roots.map((identity) => {
    const fragment = fragments.get(identity)!;
    const chain = chains.get(identity) ?? [identity];
    const declarations = fragment.definitions.declarations;
    const variables =
      declarations.length > 0
        ? declarations.map((declaration) => declaration.name).sort()
        : [
            ...new Set(
              chain.flatMap((member) => fragments.get(member)?.variables ?? []),
            ),
          ].sort();
    return {
      identity,
      variant: fragment.variant ?? "initial",
      agent: fragment.agent ?? identity.slice(identity.lastIndexOf("/") + 1),
      declarations,
      chain,
      variables,
    };
  });
}

function includeContracts(
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
  roots: readonly string[],
  chains: ReadonlyMap<string, string[]>,
  defined: ReadonlyMap<string, ReadonlySet<string>>,
): IncludeContract[] {
  const includes: IncludeContract[] = [];
  for (const fragment of fragments.values()) {
    if (fragment.kind !== "include") continue;
    const reaching = roots.filter((root) =>
      (chains.get(root) ?? []).includes(fragment.identity),
    );
    let intersection: Set<string> | undefined;
    const superset = new Set<string>();
    for (const root of reaching) {
      const names = defined.get(root) ?? new Set<string>();
      for (const name of names) superset.add(name);
      intersection =
        intersection === undefined
          ? new Set(names)
          : new Set([...intersection].filter((name) => names.has(name)));
    }
    includes.push({
      identity: fragment.identity,
      chains: reaching,
      intersection: [...(intersection ?? new Set<string>())].sort(),
      superset: [...superset].sort(),
      variables: fragment.variables,
      guarded: fragment.guarded,
    });
  }
  return includes;
}

/** Builds the model (fragments, chains, inventory) for a layer stack. */
export function buildPromptContractModel(
  layers: readonly PromptLayer[],
  cache?: Map<string, PromptFragmentInfo>,
  identities: readonly string[] = promptIdentities(layers),
): PromptContractModel {
  const engine = createEngine(layers);
  const fragments = new Map<string, PromptFragmentInfo>();
  for (const identity of identities) {
    const fragment =
      cache?.get(identity) ??
      buildFragment(engine, layers, identity, identities);
    if (fragment !== undefined) {
      fragments.set(identity, fragment);
      cache?.set(identity, fragment);
    }
  }
  const roots = [...fragments.values()]
    .filter((fragment) => fragment.kind === "top")
    .map((fragment) => fragment.identity)
    .sort();
  const chains = buildChains(roots, fragments);
  const defined = new Map<string, ReadonlySet<string>>();
  for (const root of roots) {
    defined.set(root, definedNamesFor(root, chains, fragments));
  }
  const tops = topContracts(roots, chains, fragments);
  const includes = includeContracts(fragments, roots, chains, defined);
  return { fragments, roots, chains, defined, tops, includes };
}

/** Analyzes a single fragment, for identities outside the prompt listing. */
export function analyzePromptFragment(
  layers: readonly PromptLayer[],
  engine: ReturnType<typeof createEngine>,
  identity: string,
  identities: readonly string[],
  cache?: Map<string, PromptFragmentInfo>,
): PromptFragmentInfo | undefined {
  const cached = cache?.get(identity);
  if (cached !== undefined) return cached;
  const fragment = buildFragment(engine, layers, identity, identities);
  if (fragment !== undefined) cache?.set(identity, fragment);
  return fragment;
}

/** The model for a layer stack; a library built over the same layers owns the cached one. */
export function promptModel(
  options: PromptContractModelOptions,
): PromptContractModel {
  return options.library?.model?.() ?? buildPromptContractModel(options.layers);
}

/** Whether an addendum sits after the fragment's definitions block start. */
export function addendumAfterDefinitions(
  fragment: PromptFragmentInfo,
): boolean {
  if (fragment.addenda.length === 0) return false;
  const baseStart = definitionsStart(fragment.base);
  if (baseStart === undefined) return false;
  const marker = firstAddendumMarker(fragment.base);
  return marker < 0 || marker >= baseStart;
}
