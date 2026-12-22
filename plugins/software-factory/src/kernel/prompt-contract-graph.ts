/** The prompt include graph, top chains and variable definitions. */

import { shippedBaseTexts } from "./prompt-contract-config.js";
import {
  firstAddendumMarker,
  parseDefinitions,
} from "./prompt-contract-definitions.js";
import {
  guardedFor,
  parseIncludeEdges,
  referencedVariables,
  scopeOf,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import type {
  FragmentAddendum,
  FragmentIncludeProblem,
  IncludeContract,
  PromptContractModel,
  PromptContractModelOptions,
  PromptFragmentInfo,
  PromptTopVariant,
  TopContract,
} from "./prompt-contract-types.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import {
  createEngine,
  effectiveFragment,
  effectiveText,
} from "./prompts-layers.js";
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

const SCOPE_DEPTH: Record<string, number> = {
  launch: 0,
  goal: 1,
  iteration: 2,
  task: 3,
  turn: 4,
};

function buildFragment(
  engine: ReturnType<typeof createEngine>,
  layers: readonly PromptLayer[],
  identity: string,
  identities: readonly string[],
): PromptFragmentInfo | undefined {
  const effective = effectiveFragment(layers, identity);
  if (effective === undefined || effective.text === undefined) return undefined;
  const base = effective.text;
  const text = effectiveText(layers, identity) ?? base;
  const top = topIdentityInfo(identity);
  const kind = fragmentKind(identity);
  const definitions = parseDefinitions(text);
  const bodyText =
    definitions.start !== undefined ? text.slice(0, definitions.start) : text;
  const body = referencedVariables(engine, identity, bodyText);
  const inner =
    definitions.content === undefined
      ? { variables: [] as string[] }
      : referencedVariables(engine, identity, definitions.content);
  const variables = [
    ...new Set([...body.variables, ...inner.variables]),
  ].sort();
  const edges = parseIncludeEdges(bodyText, identities);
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
    variables,
    bodyVariables: body.variables,
    definitionVariables: inner.variables,
    guarded: guardedFor(bodyText, body.variables),
    includes: edges.includes,
    computed: edges.computed,
    includeProblems,
    ...(scopeOf(text) !== undefined ? { scope: scopeOf(text)! } : {}),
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

function exemptRootsOf(
  roots: readonly string[],
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
  unmigrated: ReadonlySet<string>,
): Set<string> {
  const exempt = new Set<string>();
  const shipped = shippedBaseTexts();
  for (const root of roots) {
    const fragment = fragments.get(root);
    if (fragment === undefined || !unmigrated.has(root)) continue;
    if (shipped.get(root) === fragment.base) exempt.add(root);
  }
  return exempt;
}

function addChainDeclarationNames(
  identity: string,
  chains: ReadonlyMap<string, string[]>,
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
  into: Set<string>,
): void {
  for (const chainIdentity of chains.get(identity) ?? []) {
    const fragment = fragments.get(chainIdentity);
    for (const declaration of fragment?.definitions.declarations ?? []) {
      into.add(declaration.name);
    }
  }
}

function definedNamesFor(
  root: string,
  chains: ReadonlyMap<string, string[]>,
  fragments: ReadonlyMap<string, PromptFragmentInfo>,
  exempt: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  addChainDeclarationNames(root, chains, fragments, names);
  if (exempt.has(root)) {
    const fragment = fragments.get(root);
    const depth = SCOPE_DEPTH[fragment?.scope ?? "turn"] ?? 4;
    for (const variable of PROMPT_VARS) {
      if ((SCOPE_DEPTH[variable.level] ?? 4) <= depth) names.add(variable.name);
    }
  }
  return names;
}

/** Builds the contract model (fragments, chains, defined names) for layers. */
export function buildPromptContractModel(
  options: PromptContractModelOptions,
): PromptContractModel {
  const { layers, library } = options;
  const identities = [...(library.identities?.() ?? [])].sort();
  const engine = createEngine(layers);
  const fragments = new Map<string, PromptFragmentInfo>();
  for (const identity of identities) {
    const fragment = buildFragment(engine, layers, identity, identities);
    if (fragment !== undefined) fragments.set(identity, fragment);
  }
  const roots = [...fragments.values()]
    .filter((fragment) => fragment.kind === "top")
    .map((fragment) => fragment.identity)
    .sort();
  const unmigrated = options.unmigrated ?? new Set<string>();
  const exempt = exemptRootsOf(roots, fragments, unmigrated);
  const chains = buildChains(roots, fragments);
  const defined = new Map<string, ReadonlySet<string>>();
  for (const root of roots) {
    defined.set(root, definedNamesFor(root, chains, fragments, exempt));
  }
  return { fragments, roots, chains, defined, exempt };
}

/** Top contracts and include intersection/superset summaries from a model. */
export function modelInventory(model: PromptContractModel): {
  tops: TopContract[];
  includes: IncludeContract[];
} {
  const tops: TopContract[] = model.roots.map((identity) => {
    const fragment = model.fragments.get(identity)!;
    return {
      identity,
      variant: fragment.variant ?? "initial",
      agent: fragment.agent ?? identity.slice(identity.lastIndexOf("/") + 1),
      declarations: fragment.definitions.declarations,
      chain: model.chains.get(identity) ?? [identity],
      exempt: model.exempt.has(identity),
    };
  });
  const includes: IncludeContract[] = [];
  for (const fragment of model.fragments.values()) {
    if (fragment.kind !== "include") continue;
    const chains = model.roots.filter((root) =>
      (model.chains.get(root) ?? []).includes(fragment.identity),
    );
    let intersection: Set<string> | undefined;
    const superset = new Set<string>();
    for (const root of chains) {
      const defined = model.defined.get(root) ?? new Set<string>();
      for (const name of defined) superset.add(name);
      intersection =
        intersection === undefined
          ? new Set(defined)
          : new Set([...intersection].filter((name) => defined.has(name)));
    }
    includes.push({
      identity: fragment.identity,
      chains,
      intersection: [...(intersection ?? new Set<string>())].sort(),
      superset: [...superset].sort(),
      variables: fragment.variables,
      guarded: fragment.guarded,
    });
  }
  return { tops, includes };
}

/** Whether an addendum sits after the fragment's definitions block start. */
export function addendumAfterDefinitions(
  fragment: PromptFragmentInfo,
): boolean {
  if (fragment.addenda.length === 0) return false;
  const baseStart = parseDefinitions(fragment.base).start;
  if (baseStart === undefined) return false;
  const marker = firstAddendumMarker(fragment.base);
  return marker < 0 || marker >= baseStart;
}
