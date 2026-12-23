import fs from "node:fs";
import path from "node:path";
import type { Liquid } from "liquidjs";
import {
  parseDefinitions,
  stripCodeTicks,
} from "./prompt-contract-definitions.js";
import { normalizeDefinedGuards } from "./prompt-guards.js";
import {
  includeTagNames,
  parseComputedInclude,
  promptAnalyzer,
} from "./prompts-analyze.js";
import {
  createEngine,
  dedupeLayerDirs,
  effectiveText,
  layerDir,
  layerSupplies,
  loadFragment,
  missingFragmentIdentity,
  normalizeIdentity,
  overrideIdentity,
  resumedIdentityOf,
  resumedNamesOf,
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

export { includeTagNames, parseComputedInclude };

/** Rejects non-string override bodies before the engine sees them. */
function checkOverrides(overrides: Record<string, string>): void {
  for (const [name, content] of Object.entries(overrides)) {
    if (typeof content !== "string") {
      throw new TypeError(`prompt override "${name}" must be a string`);
    }
  }
}

function mergedContext(
  layers: readonly Record<string, unknown>[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  const all = extra === undefined ? layers : [...layers, extra];
  for (const layer of all) {
    const descs = Object.getOwnPropertyDescriptors(layer);
    for (const key of Object.keys(descs)) {
      const desc = descs[key]!;
      if ("value" in desc) {
        Object.defineProperty(ctx, key, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: desc.value,
        });
        continue;
      }
      const get = desc.get;
      let done = false;
      let memo: unknown;
      Object.defineProperty(ctx, key, {
        enumerable: true,
        configurable: true,
        get(): unknown {
          if (get !== undefined && !done) {
            memo = get.call(layer);
            done = true;
          }
          return memo;
        },
        set(next: unknown): void {
          Object.defineProperty(ctx, key, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: next,
          });
        },
      });
    }
  }
  return ctx;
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

/** Applies declared defaults from a fragment's text to `vars` when absent. */
function applyDeclarations(
  engine: Liquid,
  layers: readonly PromptLayer[],
  text: string,
  vars: Record<string, unknown>,
): void {
  for (const declaration of parseDefinitions(text, (name) =>
    effectiveText(layers, `include/${name}`),
  ).declarations) {
    if (declaration.name in vars) continue;
    const clean = stripCodeTicks(declaration.expression);
    if (clean === "") continue;
    try {
      vars[declaration.name] =
        !clean.includes("{{") && !clean.includes("{%")
          ? clean
          : engine.parseAndRenderSync(normalizeDefinedGuards(clean), vars);
    } catch {
      if (declaration.default !== undefined)
        vars[declaration.name] = declaration.default;
    }
  }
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

function layerIdentities(layers: readonly PromptLayer[]): string[] {
  const found = new Set<string>();
  for (const layer of layers) {
    for (const identity of Object.keys(layer.texts ?? {})) {
      if (isPromptTextIdentity(identity)) {
        found.add(identity);
      }
    }
    const dir = layerDir(layer);
    if (dir === undefined || !fs.existsSync(dir)) continue;
    for (const file of walkMarkdownFiles(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      if (isPromptFileName(rel)) {
        found.add(rel.slice(0, -3));
      }
    }
  }
  return [...found].sort();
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
  const { requiredVariables, requireVars } = promptAnalyzer(engine, layers);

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
      return layerIdentities(layers);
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
    resumedNames(): string[] {
      return resumedNamesOf(layers);
    },
    placeholders(
      fragment: string,
      vars: Record<string, unknown> = {},
    ): string[] {
      return requiredVariables(fragment, mergedContext(scopeLayers, vars));
    },
    render(fragment: string, vars?: Record<string, unknown>): string {
      const { identity, text } = loadFragment(layers, fragment);
      if (!text.includes("{{") && !text.includes("{%")) return text;
      const merged = mergedContext(scopeLayers, vars);
      applyDeclarations(engine, layers, text, merged);
      requireVars(identity, merged);
      try {
        return engine.renderFileSync(identity, merged);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (
          message.includes("ENOENT") ||
          message.includes("Failed to lookup")
        ) {
          const missing = missingFragmentIdentity(message) ?? fragment;
          throw new Error(`Prompt fragment "${missing}" not found`);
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
