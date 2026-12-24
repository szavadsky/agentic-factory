import fs from "node:fs";
import path from "node:path";
import {
  analyzePromptFragment,
  buildPromptContractModel,
  promptIdentities,
} from "./prompt-contract-graph.js";
import { evaluateDeclaration } from "./prompt-contract-render.js";
import type {
  ComputedIncludeEdge,
  PromptContractModel,
  PromptDefinition,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import {
  createEngine,
  dedupeLayerDirs,
  layerDir,
  layerSupplies,
  loadFragment,
  missingFragmentIdentity,
  normalizeIdentity,
  overrideIdentity,
  promptContext,
  resumedIdentityOf,
  variantIdentityOf,
  withSourceContext,
} from "./prompts-layers.js";
import {
  checkFlatLayerDirs,
  matchesPromptSuffix,
  walkMarkdownFiles,
} from "./prompts-layout.js";
import type {
  PromptLayer,
  PromptLibrary,
  PromptVariant,
} from "./prompts-types.js";

/** Rejects non-string override bodies before the engine sees them. */
function checkOverrides(overrides: Record<string, string>): void {
  for (const [name, content] of Object.entries(overrides)) {
    if (typeof content !== "string") {
      throw new TypeError(`prompt override "${name}" must be a string`);
    }
  }
}

/**
 * Defines a memoized lazy prompt variable: the first read computes the value,
 * and a later assignment stores an override instead of recomputing it.
 */
export function defineLazyPromptVar(
  vars: Record<string, unknown>,
  key: string,
  compute: () => unknown,
): void {
  let value: unknown;
  let initialized = false;
  Object.defineProperty(vars, key, {
    configurable: true,
    enumerable: true,
    get(): unknown {
      if (!initialized) {
        value = compute();
        initialized = true;
      }
      return value;
    },
    set(next: unknown): void {
      value = next;
      initialized = true;
    },
  });
}

/** Applies declared defaults from a fragment's definitions to `vars` when absent. */
function applyDeclarations(
  engine: ReturnType<typeof createEngine>,
  declarations: readonly PromptDefinition[],
  vars: Record<string, unknown>,
): void {
  for (const declaration of declarations) {
    if (declaration.name in vars) continue;
    const value = evaluateDeclaration(engine, declaration, vars);
    if (value !== undefined) vars[declaration.name] = value;
  }
}

/**
 * Required variables of `fragment`'s literal and computed include closure,
 * minus optional names. Computed includes follow their concrete fragment only
 * when `vars` supplies a non-empty value.
 */
function requiredVariables(
  layers: readonly PromptLayer[],
  fragmentOf: (identity: string) => PromptFragmentInfo,
  fragment: PromptFragmentInfo,
  vars: Record<string, unknown>,
): Set<string> {
  const names = new Set<string>();
  const optional = new Set<string>();
  const computed: ComputedIncludeEdge[] = [];
  const computedSeen = new Set<string>();
  const visited = new Set<string>();
  const visit = (current: PromptFragmentInfo): void => {
    if (visited.has(current.identity)) return;
    visited.add(current.identity);
    if (current.syntaxError !== undefined) {
      throw withSourceContext(
        layers,
        current.identity,
        new Error(current.syntaxError),
      );
    }
    if (current.definitionSyntaxError !== undefined) {
      throw withSourceContext(
        layers,
        current.identity,
        new Error(current.definitionSyntaxError),
      );
    }
    for (const name of current.variables) names.add(name);
    for (const name of current.optional) optional.add(name);
    if (current.missingIncludes.length > 0) {
      throw new Error(
        `Prompt fragment "${current.missingIncludes[0]}" not found`,
      );
    }
    for (const edge of current.textComputed) {
      const key = `${edge.variable}\0${edge.prefix}\0${edge.suffix}`;
      if (computedSeen.has(key)) continue;
      computedSeen.add(key);
      computed.push(edge);
    }
    for (const next of current.literalIncludes) {
      visit(fragmentOf(next));
    }
  };
  visit(fragment);
  for (let index = 0; index < computed.length; index += 1) {
    const edge = computed[index]!;
    names.add(edge.variable);
    const raw = vars[edge.variable];
    if (raw === undefined || raw === "") continue;
    const value = typeof raw === "string" ? raw : String(raw);
    const concrete = `include/${normalizeIdentity(`${edge.prefix}${value}${edge.suffix}`)}`;
    visit(fragmentOf(concrete));
  }
  return new Set([...names].filter((name) => !optional.has(name)));
}

/**
 * Loads and renders prompt templates through LiquidJS over `layers`, most
 * specific first. `defaults` are launch-wide variables merged under every
 * render's own vars: an explicit var wins, so callers that do not know a
 * default still render.
 */
export function libraryFromLayers(
  rawLayers: readonly PromptLayer[],
  opts: {
    defaults?: Record<string, unknown>;
    env?: Record<string, string>;
  },
): PromptLibrary {
  const shippedDir =
    rawLayers.at(-1) === undefined ? undefined : layerDir(rawLayers.at(-1)!);
  const layers = dedupeLayerDirs(rawLayers);
  checkFlatLayerDirs(layers, shippedDir);
  const rootLayer: Record<string, unknown> = {};
  Object.defineProperties(
    rootLayer,
    Object.getOwnPropertyDescriptors(opts.defaults ?? {}),
  );
  Object.defineProperty(rootLayer, "env", {
    enumerable: true,
    configurable: true,
    writable: true,
    value: opts.env ?? rootLayer.env ?? {},
  });
  const engine = createEngine(layers);
  const fragmentCache = new Map<string, PromptFragmentInfo>();
  let modelCache: PromptContractModel | undefined;
  let identitiesCache: string[] | undefined;
  const identities = (): string[] =>
    (identitiesCache ??= promptIdentities(layers));
  const getModel = (): PromptContractModel =>
    (modelCache ??= buildPromptContractModel(
      layers,
      fragmentCache,
      identities(),
    ));
  const fragmentOf = (identity: string): PromptFragmentInfo => {
    const fragment =
      modelCache?.fragments.get(identity) ??
      fragmentCache.get(identity) ??
      analyzePromptFragment(
        layers,
        engine,
        identity,
        identities(),
        fragmentCache,
      );
    if (fragment === undefined) {
      throw new Error(`Prompt fragment "${identity}" not found`);
    }
    return fragment;
  };
  const requiredOf = (
    fragment: PromptFragmentInfo,
    vars: Record<string, unknown>,
  ): string[] =>
    [...requiredVariables(layers, fragmentOf, fragment, vars)].sort();

  const makeScope = (
    scopeLayers: readonly Record<string, unknown>[],
  ): PromptLibrary => ({
    defaults: rootLayer,
    child(values: Record<string, unknown>): PromptLibrary {
      return makeScope([...scopeLayers, values]);
    },
    has(fragment: string): boolean {
      const name = normalizeIdentity(fragment);
      if (name.includes("/")) {
        return layers.some((layer) => layerSupplies(layer, name));
      }
      return layers.some(
        (layer) =>
          layerSupplies(layer, `top/initial/${name}`) ||
          layerSupplies(layer, `top/messages/${name}`),
      );
    },
    identities(): string[] {
      return identities();
    },
    model(): PromptContractModel {
      return getModel();
    },
    resumedIdentity(fragment: string): string | undefined {
      const name = normalizeIdentity(fragment);
      return name.includes("/") ? undefined : resumedIdentityOf(layers, name);
    },
    variantIdentity(
      fragment: string,
      variant: PromptVariant,
    ): string | undefined {
      const name = normalizeIdentity(fragment);
      if (name.includes("/")) return undefined;
      if (variant === "initial") {
        const identity = `top/initial/${name}`;
        return layers.some((layer) => layerSupplies(layer, identity))
          ? identity
          : undefined;
      }
      return variantIdentityOf(layers, name, variant);
    },
    placeholders(
      fragment: string,
      vars: Record<string, unknown> = {},
    ): string[] {
      const { identity } = loadFragment(layers, fragment);
      return requiredOf(fragmentOf(identity), promptContext(scopeLayers, vars));
    },
    render(fragment: string, vars?: Record<string, unknown>): string {
      const { identity, text } = loadFragment(layers, fragment);
      if (!text.includes("{{") && !text.includes("{%")) return text;
      const info = fragmentOf(identity);
      const merged = promptContext(scopeLayers, vars);
      applyDeclarations(engine, info.definitions.declarations, merged);
      const missing = requiredOf(info, merged).filter(
        (name) => !(name in merged),
      );
      if (missing.length > 0) {
        throw new Error(
          `Missing required prompt variables for "${identity}": ${missing.join(
            ", ",
          )}`,
        );
      }
      try {
        return engine.renderFileSync(identity, merged);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (
          message.includes("ENOENT") ||
          message.includes("Failed to lookup")
        ) {
          const missingName = missingFragmentIdentity(message) ?? fragment;
          throw new Error(`Prompt fragment "${missingName}" not found`, {
            cause: error,
          });
        }
        throw withSourceContext(layers, identity, error);
      }
    },
  });
  return makeScope([rootLayer]);
}

const frozenBundledLayers = new Map<string, PromptLayer>();

/** Snapshot the packaged prompt tree once per path so landed prompt edits wait for a restart. */
export function frozenBundledLayer(dir: string): PromptLayer {
  const resolved = path.resolve(dir);
  const cached = frozenBundledLayers.get(resolved);
  if (cached !== undefined) return cached;
  const texts: Record<string, string> = {};
  const addenda: Record<string, string[]> = {};
  for (const file of walkMarkdownFiles(resolved)) {
    const rel = path.relative(resolved, file).split(path.sep).join("/");
    if (matchesPromptSuffix(rel, ".addendum.md")) {
      const identity = rel.slice(0, -".addendum.md".length);
      let list = addenda[identity];
      if (list === undefined) {
        list = [];
        addenda[identity] = list;
      }
      list.push(fs.readFileSync(file, "utf8"));
    } else {
      texts[rel.slice(0, -3)] = fs.readFileSync(file, "utf8");
    }
  }
  const layer: PromptLayer = { dir: resolved, texts, addenda, frozen: true };
  frozenBundledLayers.set(resolved, layer);
  return layer;
}

export function loadPromptLibrary(opts: {
  builtinDir: string;
  overrideDirs?: string[];
  overrides?: Record<string, string>;
  defaults?: Record<string, unknown>;
  env?: Record<string, string>;
  /** Snapshot the bundled directory once per process instead of reading it per render. */
  snapshotBuiltin?: boolean;
}): PromptLibrary {
  const overrides = opts.overrides ?? {};
  checkOverrides(overrides);
  const texts: Record<string, string> = {};
  for (const [key, text] of Object.entries(overrides)) {
    texts[overrideIdentity(key)] = text;
  }
  const layers: PromptLayer[] = [
    ...(Object.keys(texts).length > 0 ? [{ texts, overrides: true }] : []),
    ...(opts.overrideDirs ?? []).map((dir) => ({ dir })),
    opts.snapshotBuiltin === true
      ? frozenBundledLayer(opts.builtinDir)
      : { dir: opts.builtinDir },
  ];
  return libraryFromLayers(layers, {
    defaults: opts.defaults,
    env: opts.env,
  });
}
